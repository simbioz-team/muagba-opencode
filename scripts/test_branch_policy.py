"""Проверки единого модуля публикации."""

import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import branch_policy as bp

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


if __name__ == "__main__":
    unittest.main()
