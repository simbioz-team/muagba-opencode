"""Проверки единого модуля публикации."""

import json
import io
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import branch_policy as bp
import branch_rules
import delivery_hooks


class PublicationReadClassification(unittest.TestCase):
    def test_literal_reads_are_not_publication(self):
        for cmd in ("gh run list --event push --json status", "rg -n push docs", "cat docs/push.md",
                    r"git -C ../repo grep -n -E 'git push|\.push' HEAD -- src",
                    "grep -Ei 'push|pr merge'", "git show HEAD:.opencode/push-branch",
                    "diff -u --label a/push --label b/push <(git show HEAD:push) file",
                    """python3 -B /plugin/scripts/branch_policy.py <<< '{"command":"git push origin main"}'"""):
            with self.subTest(cmd=cmd):
                self.assertTrue(bp.is_plain_read(cmd))

    def test_publication_and_opaque_arguments_require_the_existing_policy(self):
        for cmd in (
            "git push origin main", "gh pr create", "gh pr merge 1",
            "bash -c 'git push origin main'", "timeout 1 git push origin main",
            "gh run list --event push && git push origin main",
            "gh run list --event push # comment\n git push origin main",
            'gh run list --event "$(git push origin main)"',
            "rg --pre push docs", "rg push {--pre,docs}", "cat docs/push.md > output",
            "cat 'docs/push.md",
            "git grep -n 'push' | git push origin main", "git grep -O'git push' push",
            "grep -Ei 'push' $(git push)", "diff -u --label a --label b <(git push) file",
            "python3 -B /plugin/scripts/branch_policy.py <<< 'push'; git push",
        ):
            with self.subTest(cmd=cmd):
                self.assertFalse(bp.is_plain_read(cmd))


class LegacyPublication(unittest.TestCase):
    def setUp(self) -> None:
        fixture = tempfile.TemporaryDirectory()
        self.addCleanup(fixture.cleanup)
        self.repo = Path(fixture.name)
        self.config = self.repo / ".opencode" / "branch-rules.json"
        self.config.parent.mkdir()
        self.git = self.enterContext(mock.patch.object(bp.subprocess, "run", side_effect=self.git_query))

    def git_query(self, args: list[str], **_kwargs: object) -> subprocess.CompletedProcess[str]:
        if args == ["git", "rev-parse", "--show-toplevel"]:
            return subprocess.CompletedProcess(args, 0, f"{self.repo}\n")
        if args == ["git", "rev-parse", "--path-format=absolute", "--git-common-dir"]:
            return subprocess.CompletedProcess(args, 0, f"{self.repo / '.git'}\n")
        if args == ["git", "symbolic-ref", "-q", "refs/remotes/origin/HEAD"]:
            return subprocess.CompletedProcess(args, 1, "")
        self.fail(f"unexpected subprocess: {args}")

    def assert_decision(self, cmd: str, expected: str) -> str:
        result = bp.judge(cmd, str(self.repo))
        self.assertIsNotNone(result, cmd)
        assert result is not None
        out = result["hookSpecificOutput"]
        self.assertEqual(out["permissionDecision"], expected, cmd)
        return out["permissionDecisionReason"]

    def test_missing_rules_keep_explicit_push_to_main_and_develop_denied(self) -> None:
        for cmd in ("git push origin main", "git push upstream develop", "git push --repo=origin main",
                    "git push origin HEAD:refs/heads/main", "git status && git push origin HEAD:develop"):
            with self.subTest(cmd=cmd):
                self.assertIn("пуш в защищённую ветку", self.assert_decision(cmd, "deny"))

    def test_publication_effects_and_strict_commands(self):
        data = json.loads(branch_rules.default_file().read_text())
        self.config.write_text(json.dumps(data))
        cmd = "gh pr create --head feature/demo --base develop"
        self.assert_decision(cmd, "allow")
        policy = json.loads(branch_rules.PUBLICATION.read_text())
        local = self.repo / "policy.json"
        with mock.patch.object(branch_rules, "PUBLICATION", local):
            policy["effects"]["verifiedCreate"] = "ask"
            policy["blockedCommands"].append("fetch")
            local.write_text(json.dumps(policy))
            self.assert_decision(cmd, "ask")
            with self.assertRaises(branch_rules.RulesError):
                branch_rules.created_branches("git fetch origin", strict=True)
            self.assertEqual(branch_rules.created_branches("git fetch origin"), [])
            policy["effects"]["unverifiedCreate"] = "allow"
            local.write_text(json.dumps(policy))
            self.assertIn("effects", self.assert_decision(cmd, "deny"))

    def test_delivery_read_and_worktree_modes(self):
        def guard(command):
            return branch_rules.created_branches("git " + command, strict=True)
        for args in ("HEAD", "-q HEAD", "--short -q HEAD"):
            self.assertEqual(guard("symbolic-ref " + args), [])
        for command in ("symbolic-ref -d HEAD", "symbolic-ref --delete HEAD",
                        "symbolic-ref refs/heads/x HEAD", "worktree add path",
                        "worktree add path -- -d", "worktree add --reason -d path"):
            with self.subTest(command=command), self.assertRaises(branch_rules.RulesError):
                guard(command)
        self.assertEqual(guard("worktree add -d path"), [])
        self.assertEqual(guard("worktree add -b feature/x path"), ["feature/x"])
        policy = json.loads(branch_rules.PUBLICATION.read_text())
        local = self.repo / "policy.json"
        local.write_text(json.dumps({**policy, "allowHeadRead": False, "worktreeAddModes": ["branch"]}))
        with mock.patch.object(branch_rules, "PUBLICATION", local):
            for command in ("symbolic-ref HEAD", "worktree add --detach path"):
                with self.assertRaises(branch_rules.RulesError):
                    guard(command)
            self.assertEqual(guard("worktree add -b feature/x path"), ["feature/x"])

    def test_worktree_add_options(self):
        def guard(args):
            return branch_rules.created_branches("git worktree add " + args, strict=True)
        for flag in ("--relative-paths", "--no-relative-paths", "--no-force", "--no-quiet",
                     "--no-lock", "--no-reason", "--no-orphan", "--no-checkout", "--no-track"):
            with self.subTest(flag=flag):
                self.assertEqual(guard(flag + " -d path HEAD"), [])
                self.assertEqual(guard(flag + " -b feature/x path HEAD"), ["feature/x"])
        self.assertEqual(guard("-qfd path HEAD"), [])
        self.assertEqual(guard("--no-detach -b feature/x path HEAD"), ["feature/x"])
        policy = json.loads(branch_rules.PUBLICATION.read_text())
        local = self.repo / "policy.json"
        policy["worktreeAddFlags"].remove("--relative-paths")
        local.write_text(json.dumps(policy))
        with mock.patch.object(branch_rules, "PUBLICATION", local):
            for args in ("--relative-paths -d path HEAD", "-d --no-detach path HEAD",
                         "--no-lock path HEAD", "--orphan path", "--unknown -d path"):
                with self.subTest(args=args), self.assertRaises(branch_rules.RulesError):
                    guard(args)
            self.assertEqual(guard("--no-lock -b feature/x path HEAD"), ["feature/x"])
            policy["worktreeAddFlags"].append("--orphan")
            local.write_text(json.dumps(policy))
            with self.assertRaises(branch_rules.RulesError):
                branch_rules.publication_policy()

    def test_contract_uses_distribution_schema(self):
        source = json.loads(branch_rules.PUBLICATION_SCHEMA.read_text())
        local = self.repo / "policy.schema.json"
        with mock.patch.object(branch_rules, "PUBLICATION_SCHEMA", local):
            with self.assertRaises(branch_rules.RulesError):
                branch_rules.publication_policy()
            for path in (("mergeDraft",), ("mergeStates", "items"),
                         ("prePush", "properties", "branchPrefix"), ("prePush", "properties", "otherRefs")):
                rule = source["properties"]
                for part in path:
                    rule = rule[part]
                previous = rule["const"]
                rule["const"] = "different"
                local.write_text(json.dumps(source))
                with self.subTest(path=path), self.assertRaises(branch_rules.RulesError):
                    branch_rules.publication_policy()
                rule["const"] = previous

    def test_probe_cannot_discard_flags_that_change_destination_or_checks(self):
        policy = json.loads(branch_rules.PUBLICATION.read_text())
        schema = json.loads(branch_rules.PUBLICATION.with_suffix(".schema.json").read_text())
        self.assertEqual(set(schema["properties"]["probeFlags"]["items"]["enum"]), set(policy["probeFlags"]))
        local = self.repo / "policy.json"
        with mock.patch.object(branch_rules, "PUBLICATION", local):
            for change in ({"mergeDraft": True}, {"mergeDraft": 0}, {"mergeStates": ["BLOCKED"]},
                           {"prePush": {**policy["prePush"], "otherRefs": "allow"}},
                           {"prePush": {**policy["prePush"], "branchPrefix": "refs/tags/"}},
                           {"allowHeadRead": 1}, {"worktreeAddModes": ["implicit"]},
                           {"requireKnownRemoteHead": 1}):
                with self.subTest(change=change), self.assertRaises(branch_rules.RulesError):
                    local.write_text(json.dumps({**policy, **change}))
                    branch_rules.publication_policy()
            local.write_text(json.dumps({**policy, "mergeStates": [], "requireKnownRemoteHead": True}))
            self.assertEqual(branch_rules.publication_policy()["mergeStates"], [])
            for flag in ("--mirror", "--all", "--force", "--no-verify", "--repo=other", "--delete"):
                with self.subTest(flag=flag), self.assertRaises(branch_rules.RulesError):
                    local.write_text(json.dumps({**policy, "probeFlags": [flag]}))
                    branch_rules.publication_policy()
            local.write_text(json.dumps({**policy, "probeFlags": ["--quiet"]}))
            self.assertEqual(branch_rules.publication_policy()["probeFlags"], ["--quiet"])

    def test_missing_rules_do_not_change_unrelated_decisions(self) -> None:
        for cmd in ("git status", "git push", "git push origin feature/example",
                    "git push origin main-preview", "git push origin main:feature/example",
                    "git push origin refs/tags/main", "git push origin feature/example && git status",
                    "gh pr create --base develop", "gh pr merge 42"):
            with self.subTest(cmd=cmd):
                self.assertIsNone(bp.judge(cmd, str(self.repo)))

    def test_explicit_config_replaces_legacy_protected_names(self) -> None:
        self.config.write_text(json.dumps({
            "protected": ["stable"],
            "branches": {"work": "<key>"},
            "key": "[a-z]+",
            "worktrees": {"agent": [], "task": [], "legacy": []},
        }))
        self.assertIn("stable", self.assert_decision("git push origin stable", "deny"))
        with mock.patch.object(bp, "current_branch", return_value="main"):
            probe = subprocess.CompletedProcess([], 0, "=\trefs/heads/main:refs/heads/main\t[up to date]\n")
            self.git.side_effect = lambda args, **kwargs: (
                probe if args == ["git", "push", "--dry-run", "--porcelain", "--no-verify", "origin", "main"]
                else self.git_query(args, **kwargs)
            )
            self.assert_decision("git push origin main", "allow")

    def test_invalid_project_rules_are_not_a_legacy_project(self) -> None:
        self.config.write_text("{")
        reason = self.assert_decision("git push origin feature/example", "deny")
        self.assertIn("битый JSON", reason)

    def test_non_file_project_rules_are_not_a_legacy_project(self) -> None:
        self.config.mkdir()
        reason = self.assert_decision("git push origin feature/example", "deny")
        self.assertIn("не удалось прочитать branch-rules.json", reason)


class RepoOnBranch:
    """Временный репозиторий, стоящий на заданной ветке."""

    def __init__(self, branch: str) -> None:
        self.dir = tempfile.TemporaryDirectory()
        checkout = Path(self.dir.name) / "checkout"
        remote = Path(self.dir.name) / "origin.git"
        subprocess.run(["git", "init", "-q", "-b", branch, checkout], check=True)
        subprocess.run(["git", "init", "-q", "--bare", remote], check=True)
        self.checkout = str(checkout)
        self.git("remote", "add", "origin", str(remote))
        self.git("config", "push.default", "current")
        self.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid",
                 "commit", "-qm", "fixture", "--allow-empty")
        for name in {"feat/x", "setup/e7"} - {branch}:
            self.git("branch", name)
        config = checkout / ".opencode" / "branch-rules.json"
        config.parent.mkdir()
        template = Path(__file__).resolve().parents[1] / "template/.opencode/branch-rules.json"
        rules = json.loads(template.read_text())
        rules["branches"].update({"fixture": "feat/<key>", "fixtureSetup": "setup/<key>"})
        rules["delivery"]["merge"] = {"method": "merge", "requiredChecks": ["CI"]}
        config.write_text(json.dumps(rules))

    def git(self, *args: str) -> None:
        subprocess.run(["git", "-C", self.checkout, *args], check=True)

    def __enter__(self) -> str:
        return self.checkout

    def __exit__(self, *exc: object) -> None:
        self.dir.cleanup()


class BranchPolicyTest(unittest.TestCase):
    def setUp(self) -> None:
        fixture = RepoOnBranch("feat/x")
        self.addCleanup(fixture.dir.cleanup)
        self.repo = fixture.checkout

    def verdict(self, cmd: str, cwd: str | None = None) -> str | None:
        result = bp.judge(cmd, self.repo if cwd is None else cwd)
        return result["hookSpecificOutput"]["permissionDecision"] if result else None


class GitPush(BranchPolicyTest):
    def test_project_can_publish_unprotected_branches(self):
        config = Path(self.repo) / ".opencode/branch-rules.json"
        rules = json.loads(config.read_text())
        cmd = "git push origin HEAD:refs/heads/misc/topic"
        self.assertEqual(self.verdict(cmd), "deny")
        rules["delivery"]["allowUnprotected"] = True
        rules["protected"].append("stable")
        config.write_text(json.dumps(rules))
        self.assertEqual(self.verdict(cmd), "allow")
        for name in [*rules["protected"], "master"]:
            self.assertEqual(self.verdict(f"git push origin HEAD:refs/heads/{name}"), "deny")
        self.assertEqual(self.verdict("gh pr create --head misc/topic --base develop"), "allow")
        self.assertEqual(self.verdict("gh pr create --head misc/topic --base main"), "ask")
        self.assertEqual(self.verdict("gh pr create --head main --base develop"), "ask")
        with mock.patch.object(delivery_hooks, "project_file", return_value=config), \
             mock.patch.object(delivery_hooks, "load", return_value=branch_rules.load(self.repo)), \
             mock.patch.object(delivery_hooks, "check_remote_head"):
            for name in ["misc/topic", "main", "develop", "stable", "master"]:
                with mock.patch("sys.stdin", io.StringIO(f"HEAD abc refs/heads/{name} def\n")):
                    if name == "misc/topic":
                        delivery_hooks.main(["pre-push", "origin"])
                    else:
                        with self.assertRaises(branch_rules.RulesError):
                            delivery_hooks.main(["pre-push", "origin"])

    def test_force_respects_configured_push_destination(self) -> None:
        fixture = RepoOnBranch("feat/x")
        with fixture as repo:
            fixture.git("config", "remote.origin.push", "refs/heads/feat/x:refs/heads/feature/demo")
            for name in ("develop", "feature/demo"):
                fixture.git("symbolic-ref", "refs/remotes/origin/HEAD", f"refs/remotes/origin/{name}")
                for cmd in ("git push", "git push --force", "git push --force origin", "git push -f"):
                    with self.subTest(cmd=cmd, name=name):
                        expected = "deny" if name == "feature/demo" else "allow" if cmd == "git push" else "ask"
                        self.assertEqual(self.verdict(cmd, repo), expected)
            fixture.git("config", "remote.origin.push", "refs/heads/feat/*:refs/heads/feature/*")
            fixture.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/feature/x")
            self.assertEqual(self.verdict("git push --force", repo), "deny")

    def test_implicit_push_cannot_lower_protected_branch_to_ask(self) -> None:
        fixture = RepoOnBranch("develop")
        with fixture as repo:
            fixture.git("remote", "add", "upstream", str(Path(repo).parent / "origin.git"))
            self.assertEqual(self.verdict("git push", repo), "deny")
            self.assertEqual(self.verdict("git push --force", repo), "deny")

    def test_remote_head_without_delivery(self) -> None:
        fixture = RepoOnBranch("feature/demo")
        with fixture as repo:
            config = Path(repo) / ".opencode/branch-rules.json"
            data = json.loads(config.read_text())
            del data["delivery"]
            config.write_text(json.dumps(data))
            fixture.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/feature/demo")
            for cmd in ("git push origin feature/demo", "git push", "git push origin feat/x feature/demo",
                        "git push --force origin feature/demo", "git push --force origin HEAD",
                        "git push origin +feat/x:feature/demo", "git push origin --delete feature/demo",
                        "git push origin feat/x:refs/heads/feature/demo"):
                with self.subTest(cmd=cmd):
                    self.assertEqual(self.verdict(cmd, repo), "deny")
            self.assertEqual(self.verdict(f"git -C {repo} push origin feature/demo"), "deny")
            self.assertEqual(self.verdict("git push origin feat/x", repo), "allow")

    def test_push_requires_known_head_for_configured_remote(self) -> None:
        fixture = RepoOnBranch("feature/demo")
        with fixture as repo:
            fixture.git("remote", "rename", "origin", "team")
            config = Path(repo) / ".opencode/branch-rules.json"
            data = json.loads(config.read_text())
            data["delivery"]["remote"] = "team"
            config.write_text(json.dumps(data))
            cmd = "git push team feature/demo"
            self.assertEqual(self.verdict(cmd, repo), "allow")
            policy = json.loads(branch_rules.PUBLICATION.read_text())
            local = Path(repo) / "policy.json"
            local.write_text(json.dumps({**policy, "requireKnownRemoteHead": True}))
            with mock.patch.object(branch_rules, "PUBLICATION", local):
                self.assertEqual(self.verdict(cmd, repo), "deny")
                fixture.git("symbolic-ref", "refs/remotes/team/HEAD", "refs/remotes/team/feature/demo")
                self.assertEqual(self.verdict(cmd, repo), "deny")
                fixture.git("symbolic-ref", "refs/remotes/team/HEAD", "refs/remotes/team/develop")
                self.assertEqual(self.verdict(cmd, repo), "allow")
                self.assertEqual(self.verdict("git push", repo), "allow")
                fixture.git("remote", "add", "origin", str(Path(repo).parent / "origin.git"))
                fixture.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/feature/demo")
                self.assertEqual(self.verdict("git push", repo), "ask")
                fixture.git("config", "remote.pushDefault", "team")
                self.assertEqual(self.verdict("git push", repo), "allow")

    def test_push_to_feature_branch_allowed(self) -> None:
        self.assertEqual(self.verdict("git push -u origin setup/e7"), "allow")

    def test_bare_push_from_feature_branch_allowed(self) -> None:
        with RepoOnBranch("feat/x") as repo:
            self.assertEqual(self.verdict("git push", repo), "allow")

    def test_push_to_develop_is_denied(self) -> None:
        self.assertEqual(self.verdict("git push origin develop"), "deny")

    def test_bare_push_from_develop_is_denied(self) -> None:
        with RepoOnBranch("develop") as repo:
            self.assertEqual(self.verdict("git push", repo), "deny")

    def test_refspec_into_main_is_denied(self) -> None:
        self.assertEqual(self.verdict("git push origin feat/x:main"), "deny")

    def test_force_asks(self) -> None:
        self.assertEqual(self.verdict("git push --force-with-lease origin feat/x"), "ask")
        self.assertEqual(self.verdict("git push origin +feat/x"), "ask")

    def test_delete_asks(self) -> None:
        self.assertEqual(self.verdict("git push origin --delete feat/x"), "ask")
        self.assertEqual(self.verdict("git push origin :feat/x"), "ask")

    def test_feature_push_chained_with_other_command_not_allowed(self) -> None:
        # Запрет с подсказкой, а не вопрос: вопрос ночью висит до утра.
        self.assertEqual(self.verdict("git push origin feat/x && rm -rf build"), "deny")

    def test_push_and_pr_chained_denied_with_hint(self) -> None:
        result = bp.judge("git push -u origin feat/x && gh pr create --base develop --title t", self.repo)
        assert result is not None
        self.assertEqual(result["hookSpecificOutput"]["permissionDecision"], "deny")
        self.assertIn("отдельными вызовами", result["hookSpecificOutput"]["permissionDecisionReason"])

    def test_other_commands_untouched(self) -> None:
        self.assertIsNone(self.verdict("git status --short"))

    def test_background_ampersand_is_a_separator(self) -> None:
        # Фоновый & не считался разделителем, и allow пуша протаскивал
        # соседнюю команду целиком.
        self.assertEqual(self.verdict("git push origin feat/x & rm -rf ~/x"), "deny")

    def test_hidden_push_is_denied_not_asked(self) -> None:
        # Нашёл ревьюер narta: скобки, обёртки и перенос строки прятали
        # склейку, и она уходила в вопрос человеку — ночью до утра.
        for cmd in ("(git push)", 'bash -c "git push origin feat/x"', "sh -c 'git push'",
                    "git status\ngit push origin feat/x", "git push origin feat/x 2>&1"):
            with self.subTest(cmd=cmd):
                self.assertEqual(self.verdict(cmd), "deny")

    def test_word_push_in_other_command_is_not_a_push(self) -> None:
        # Раньше слово push где угодно в составной команде давало запрет.
        self.assertIsNone(self.verdict("git status && grep -rn push docs"))
        self.assertIsNone(self.verdict('git log --oneline | grep "pr merge"'))

    def test_global_flags_and_path_do_not_hide_push(self) -> None:
        self.assertEqual(self.verdict("git -C . push origin feat/x"), "allow")
        self.assertEqual(self.verdict("git -c push.default=current push origin feat/x"), "ask")
        self.assertEqual(self.verdict("/usr/bin/git push origin feat/x"), "allow")
        self.assertEqual(self.verdict("git -C . push origin develop"), "deny")

    def test_git_c_path_is_used_for_current_branch(self) -> None:
        with RepoOnBranch("feat/y") as repo:
            self.assertEqual(self.verdict(f"git -C {repo} push", "/"), "allow")
        with RepoOnBranch("develop") as repo:
            self.assertEqual(self.verdict(f"git -C {repo} push", "/"), "deny")

    def test_body_text_with_operators_is_not_a_chain(self) -> None:
        self.assertEqual(self.verdict('gh pr create --base develop --head feat/x --title "a; b && c | d"'), "allow")


class GhPrCreate(BranchPolicyTest):
    def test_help_is_not_publication(self) -> None:
        for help_cmd in ["gh pr create --help", "gh pr create -h"]:
            self.assertIsNone(self.verdict(help_cmd))
            self.assertIsNone(self.verdict(help_cmd + " | head -83"))
            self.assertEqual(self.verdict(help_cmd + " | git push origin main"), "deny")
            self.assertEqual(self.verdict(help_cmd + " && gh pr create --base main"), "deny")
        self.assertEqual(self.verdict("gh pr create --title --help --base main"), "ask")

    def test_attached_branch_options(self) -> None:
        config = Path(self.repo) / ".opencode/branch-rules.json"
        rules = json.loads(config.read_text())
        rules["delivery"]["allowUnprotected"] = True
        config.write_text(json.dumps(rules))
        create = "gh pr create "
        normal = "--head misc/topic --base develop"
        for flag in ["-Bmain", "-B=main", "-B main", "--base=main", "-dBmain",
                     "-Hmain", "-H=main", "-H main", "--head=main", "-dHmain"]:
            for args in [f"{normal} {flag}", f"{flag} {normal}"]:
                with self.subTest(args=args):
                    self.assertEqual(self.verdict(create + args), "ask")
        for args in ["-Bmain -Hmisc/topic", "-Bdevelop -Hmain", "--base develop -Hmain",
                     "-Bdevelop -Hdemo:main", "--base develop --head demo:develop",
                     "-Bdevelop -Hdemo:", "-Bdevelop -Hdemo:other:main", "-Bdevelop -H:main",
                     "--base develop --head=", "--title --base=develop --head misc/topic"]:
            with self.subTest(args=args):
                self.assertEqual(self.verdict(create + args), "ask")
        for args in ["-Bdevelop -Hmisc/topic", "-B develop -H=misc/topic", normal + " --title '-Bmain'",
                     "--base develop --head demo:misc/topic",
                     "-R org/repo --draft --fill " + normal, "--repo=org/repo --base=develop --head=misc/topic"]:
            with self.subTest(args=args):
                self.assertEqual(self.verdict(create + args), "allow")
        self.assertEqual(self.verdict("gh -R org/repo pr create -dBdevelop -Hmisc/topic"), "allow")

    def test_feature_into_develop_allowed(self) -> None:
        self.assertEqual(self.verdict('gh pr create --base develop --head feat/x --title "t" --body "b"'), "allow")

    def test_without_explicit_base_asks(self) -> None:
        self.assertEqual(self.verdict('gh pr create --head feat/x --title "t"'), "ask")

    def test_conflicting_base_does_not_get_an_automatic_allow(self) -> None:
        self.assertEqual(self.verdict("gh pr create --base develop --base=main --head feat/x"), "ask")

    def test_into_main_asks(self) -> None:
        self.assertEqual(self.verdict("gh pr create --base main --head develop"), "ask")


def fake_pr(base: str, head: str) -> mock.MagicMock:
    return mock.MagicMock(returncode=0, stdout=json.dumps({
        "baseRefName": base, "headRefName": head, "headRefOid": "abc1234", "isDraft": False,
        "mergeStateStatus": "CLEAN", "reviewDecision": "APPROVED",
        "statusCheckRollup": [{"name": "CI", "conclusion": "SUCCESS"}],
    }))


class GhPrMerge(BranchPolicyTest):
    def setUp(self) -> None:
        super().setUp()
        policy = mock.patch.object(bp, "project_policy", return_value=bp.project_policy(self.repo))
        self.addCleanup(policy.stop)
        policy.start()

    def test_feature_into_develop_allowed(self) -> None:
        with mock.patch.object(bp.subprocess, "run", return_value=fake_pr("develop", "feat/x")):
            self.assertEqual(self.verdict("gh pr merge 5 --merge --match-head-commit abc1234"), "allow")
            with mock.patch.dict(bp.project_policy(self.repo).publication, mergeStates=[]):
                self.assertEqual(self.verdict("gh pr merge 5 --merge --match-head-commit abc1234"), "deny")

    def test_merge_requires_confirmed_non_draft_and_clean(self):
        pr = json.loads(fake_pr("develop", "feat/x").stdout)
        for change in ({"isDraft": True}, {"isDraft": None}, {"mergeStateStatus": "BLOCKED"}):
            with self.subTest(change=change), mock.patch.object(bp, "github_json", return_value={**pr, **change}):
                self.assertEqual(self.verdict("gh pr merge 5 --merge --match-head-commit abc1234"), "deny")

    def test_develop_into_main_asks(self) -> None:
        with mock.patch.object(bp.subprocess, "run", return_value=fake_pr("main", "develop")):
            self.assertEqual(self.verdict("gh pr merge 2 --merge --match-head-commit abc1234"), "deny")

    def test_repo_flag_is_passed_to_view(self) -> None:
        with mock.patch.object(bp.subprocess, "run", return_value=fake_pr("develop", "feat/x")) as run:
            self.assertEqual(self.verdict("gh -R o/r pr merge 5 --merge --match-head-commit abc1234"), "allow")
            self.assertEqual(run.call_args[0][0][:3], ["gh", "-R", "o/r"])

    def test_admin_and_missing_head_are_denied(self) -> None:
        self.assertEqual(self.verdict("gh pr merge 5 --merge --admin --match-head-commit abc1234"), "deny")
        self.assertEqual(self.verdict("gh pr merge 5 --merge"), "deny")

    def test_project_required_check_must_pass(self) -> None:
        response = fake_pr("develop", "feat/x")
        pr = json.loads(response.stdout)
        pr["statusCheckRollup"] = [{"name": "CI", "conclusion": "FAILURE"}]
        response.stdout = json.dumps(pr)
        with mock.patch.object(bp.subprocess, "run", return_value=response):
            self.assertEqual(self.verdict("gh pr merge 5 --merge --match-head-commit abc1234"), "deny")

    def test_require_approval_does_not_replace_sha_check(self):
        response = fake_pr("develop", "feat/x")
        pr = json.loads(response.stdout)
        pr["reviewDecision"] = ""
        response.stdout = json.dumps(pr)
        cmd = "gh pr merge 5 --merge --match-head-commit abc1234"
        with mock.patch.object(bp.subprocess, "run", return_value=response):
            self.assertEqual(self.verdict(cmd), "allow")
            self.assertEqual(self.verdict(cmd.replace("abc1234", "abc1235")), "deny")
            with mock.patch.dict(bp.project_policy(self.repo).publication, requireReviewApproval=True):
                self.assertEqual(self.verdict(cmd), "deny")


if __name__ == "__main__":
    unittest.main()
