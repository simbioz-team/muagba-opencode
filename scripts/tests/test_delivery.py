"""Сквозной прогон через Git и локальный bare remote, без сети."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]


class Delivery(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "repo"
        self.path.mkdir()
        self.target = "feature/demo"
        self.cmd("git", "init", "-qb", "develop")
        self.cmd("git", "config", "user.email", "test@example.org")
        self.cmd("git", "config", "user.name", "test")
        d = self.path / ".opencode"
        d.mkdir()
        for f in ("branch-rules.json", "land", "push-branch", "plugin-root"):
            shutil.copy(ROOT / "template/.opencode" / f, d)
        check = d / "check.sh"
        check.write_text("""#!/bin/sh
echo "${MUAGBA_GATE_EVENT:-$1}" >> "$LOG"
test ! -f bad
""")
        check.chmod(0o755)
        self.cmd("git", "add", ".")
        self.cmd("git", "commit", "-qm", "base")
        self.cmd("git", "init", "--bare", "-q", "../remote")
        self.cmd("git", "remote", "add", "origin", "../remote")
        self.cmd("python3", str(ROOT / "scripts/delivery_hooks.py"), "install")
        self.cmd("git", "switch", "-qc", self.target)

    def cmd(self, *args, fail=False):
        result = subprocess.run(args, cwd=self.path, capture_output=True, text=True,
                                env={**os.environ, "MUAGBA_PLUGIN_ROOT": str(ROOT),
                                     "LOG": str(self.path.parent / "checks")})
        self.assertEqual(result.returncode != 0, fail, (args, result.stderr, result.stdout))
        return result.stdout.strip()

    def task(self, i, filename=None):
        name = f"task/{self.target}/t{i:03d}"
        self.cmd("git", "switch", "-qc", name)
        (self.path / (filename or str(i))).touch()
        self.cmd("git", "add", ".")
        self.cmd("git", "commit", "-qm", name)
        sha = self.cmd("git", "rev-parse", "HEAD")
        self.cmd("git", "switch", "-q", self.target)
        return name + "@" + sha

    def test_delivery_does_not_publish_other_refs(self):
        self.cmd("git", "tag", "v1.0.0")
        self.cmd("git", "push", "origin", "refs/tags/v1.0.0", fail=True)
        self.cmd("git", "push", "origin", "HEAD:refs/notes/test", fail=True)
        self.assertFalse(self.cmd("git", "ls-remote", "origin"))
        # A non-delivery project still has the owner's ordinary release path.
        rules = self.path / ".opencode/branch-rules.json"
        data = json.loads(rules.read_text())
        del data["delivery"]
        rules.write_text(json.dumps(data))
        self.cmd("git", "push", "origin", "refs/tags/v1.0.0")

    def test_land_checks_even_with_a_legacy_quick_marker(self):
        task = self.task(1, "bad")
        previous = self.cmd("git", "rev-parse", "HEAD")
        store = self.path / ".git/muagba-delivery/quick"
        store.mkdir(parents=True, exist_ok=True)
        (store / task.split("@")[1]).write_text("SubagentStop\n")
        self.cmd("./.opencode/land", self.target, task, fail=True)
        self.assertEqual(self.cmd("git", "rev-parse", "HEAD"), previous)

    def test_candidate_gets_ignored_env_before_setup(self):
        (self.path / ".gitignore").write_text(".env\n")
        (self.path / ".env").write_text("DEVELOPMENT=fixture\n")
        (self.path / ".opencode/worktree-setup").write_text(
            'cmp -s "$MUAGBA_MAIN_CHECKOUT/.env" .env || exit 1\n'
        )
        self.cmd("git", "add", ".gitignore", ".opencode/worktree-setup")
        self.cmd("git", "commit", "-qm", "require env during setup")
        output = self.cmd("./.opencode/land", self.target, self.task(1))
        self.assertNotIn("DEVELOPMENT", output)
        self.assertEqual(self.cmd("git", "ls-files", ".env"), "")

        receiver = self.path.parent / "receiver"
        self.cmd("git", "switch", "-q", "--detach")
        self.cmd("git", "worktree", "add", "-q", str(receiver), self.target)
        self.path = receiver
        (receiver / ".env").write_text("LOCAL=override\n")
        output = self.cmd("./.opencode/land", self.target, self.task(2))
        self.assertNotIn("DEVELOPMENT", output)
        self.assertEqual((receiver / ".env").read_text(), "LOCAL=override\n")

    def test_land_cannot_credit_unconfigured_yaml(self):
        check = self.path / ".opencode/check.sh"
        check.write_text("#!/bin/sh\nprintf '%s\\n' 'Нет настроенных проверок.'\n")
        self.cmd("git", "add", ".opencode/check.sh")
        self.cmd("git", "commit", "-qm", "empty checks profile")
        previous = self.cmd("git", "rev-parse", "HEAD")
        self.cmd("./.opencode/land", self.target, self.task(1), fail=True)
        self.assertEqual(self.cmd("git", "rev-parse", "HEAD"), previous)

    def custom_plugin(self):
        plugin = self.path.parent / "plugin"
        shutil.copytree(ROOT / "scripts", plugin / "scripts")
        shutil.copytree(ROOT / "template", plugin / "template")
        return plugin

    def test_missing_configured_remote_only_blocks_publication(self):
        self.cmd("git", "remote", "rename", "origin", "upstream")
        task = self.task(1)
        self.cmd("./.opencode/land", self.target, task)
        self.assertEqual(self.cmd("git", "rev-parse", "HEAD^2"), task.split("@")[1])
        self.cmd("./.opencode/push-branch", "--final", fail=True)
        self.assertFalse(self.cmd("git", "ls-remote", "upstream"))

    def test_unknown_remote_head_only_blocks_publication(self):
        plugin = self.custom_plugin()
        policy = plugin / "scripts/git-publication.json"
        policy.write_text(json.dumps({**json.loads(policy.read_text()), "requireKnownRemoteHead": True}))
        delivery = ("python3", str(plugin / "scripts/delivery.py"))
        task = self.task(1)
        self.cmd(*delivery, self.target, task)
        self.assertEqual(self.cmd("git", "rev-parse", "HEAD^2"), task.split("@")[1])
        self.cmd(*delivery, "--push-branch", "--final", fail=True)
        self.assertFalse(self.cmd("git", "ls-remote", "origin"))
        self.cmd("git", "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop")
        self.cmd(*delivery, "--push-branch", "--final")
        self.assertIn("refs/heads/" + self.target, self.cmd("git", "ls-remote", "origin"))

    def test_push_only_protection_allows_local_land(self):
        plugin = self.custom_plugin()
        policy = plugin / "scripts/git-publication.json"
        data = json.loads(policy.read_text())
        data["additionalPushProtected"].append(self.target)
        policy.write_text(json.dumps(data))
        self.cmd("python3", str(plugin / "scripts/delivery_hooks.py"), "install")
        task = self.task(1)
        delivery = ("python3", str(plugin / "scripts/delivery.py"))
        self.cmd(*delivery, self.target, task)
        self.assertEqual(self.cmd("git", "rev-parse", "HEAD^2"), task.split("@")[1])
        self.cmd("python3", str(ROOT / "scripts/delivery_hooks.py"), "install")
        self.cmd(*delivery, "--push-branch", "--final", fail=True)
        self.cmd("python3", str(plugin / "scripts/delivery_hooks.py"), "install")
        self.cmd("./.opencode/push-branch", "--final", fail=True)
        self.assertFalse(self.cmd("git", "ls-remote", "origin"))

    def test_delivery_protects_remote_head(self):
        self.cmd("./.opencode/land", self.target, self.task(1))
        head = self.cmd("git", "rev-parse", "HEAD")
        self.cmd("git", "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/" + self.target)
        self.cmd("./.opencode/push-branch", "--final", fail=True)
        self.assertFalse(self.cmd("git", "ls-remote", "origin"))
        self.cmd("git", "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop")
        self.cmd("./.opencode/push-branch", "--final")
        self.assertEqual(self.cmd("git", "ls-remote", "--heads", "origin"), head + "\trefs/heads/" + self.target)

    def test_stricter_installed_hook_requires_known_head(self):
        installed = self.path / ".git/hooks/muagba-delivery/git-publication.json"
        policy = json.loads(installed.read_text())
        installed.write_text(json.dumps({**policy, "requireKnownRemoteHead": True}))
        task = self.task(1)
        self.cmd("./.opencode/land", self.target, task, "--final", fail=True)
        self.assertFalse(self.cmd("git", "ls-remote", "origin"))
        self.cmd("git", "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop")
        self.cmd("./.opencode/push-branch", "--final")
        self.assertIn("refs/heads/" + self.target, self.cmd("git", "ls-remote", "origin"))

    def test_batch_and_final(self):
        group = [self.task(i) for i in range(1, 6)]
        land = ("./.opencode/land", self.target)
        self.cmd(*land, *group[:4])
        self.assertFalse(self.cmd("git", "ls-remote", "--heads", "origin"))
        self.cmd(*land, group[4])
        first = self.cmd("git", "ls-remote", "--heads", "origin")
        self.assertEqual(first, self.cmd("git", "rev-parse", "HEAD") + "\trefs/heads/" + self.target)
        self.cmd(*land, self.task(6), "--final")
        self.cmd("./.opencode/push-branch", "--final")
        self.assertNotEqual(first, self.cmd("git", "ls-remote", "--heads", "origin"))
        self.assertEqual((self.path.parent / "checks").read_text().splitlines(),
                         ["SubagentStop"] * 8 + ["--ready"])

    def test_reject(self):
        self.cmd("git", "branch", "wip/foo", fail=True)
        self.cmd("git", "branch", "task/fix/other/t003", fail=True)
        self.cmd("git", "push", "origin", self.target, fail=True)
        before = self.cmd("git", "rev-parse", "HEAD")
        bad = self.task(1, "bad")
        for item in (bad, bad[:-1], bad.replace("demo", "other")):
            self.cmd("./.opencode/land", self.target, item, fail=True)
        self.assertEqual(self.cmd("git", "rev-parse", "HEAD"), before)
        self.assertTrue(list((self.path / ".git/muagba-delivery").glob("gate-*")))

    def test_legacy_wrapper_protects_project_and_default_branch(self):
        rules = self.path / ".opencode/branch-rules.json"
        data = json.loads(rules.read_text())
        del data["delivery"]
        data["protected"].append(self.target)
        rules.write_text(json.dumps(data))
        self.cmd("./.opencode/push-branch", fail=True)
        self.cmd("git", "switch", "-qc", "master")
        self.cmd("./.opencode/push-branch", fail=True)
        self.cmd("git", "switch", "-qc", "topic")
        self.cmd("git", "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/topic")
        self.cmd("./.opencode/push-branch", fail=True)
        self.cmd("git", "switch", "-qc", "other")
        self.cmd("git", "config", "push.followTags", "true")
        self.cmd("git", "tag", "-am", "release", "v1.0.0")
        self.cmd("./.opencode/push-branch")
        self.assertFalse(self.cmd("git", "ls-remote", "--tags", "origin"))
        self.assertIn("refs/heads/other", self.cmd("git", "ls-remote", "origin"))

    def test_legacy_land_distinguishes_integration_and_release(self):
        (self.path / ".opencode/branch-rules.json").unlink()
        self.cmd("git", "branch", "main")
        self.cmd("git", "branch", "custom")
        self.cmd("git", "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/custom")
        self.cmd("./.opencode/land", "develop", self.target, "--dry-run")
        for target in ("main", "custom"):
            out = self.cmd("./.opencode/land", target, self.target, "--dry-run", fail=True)
            self.assertIn("основная ветка", out)

    def test_standalone_sync_and_branch_guard(self):
        guard = ROOT / "scripts/branch_guard.sh"
        def guarded(command):
            return subprocess.run(["bash", guard], cwd=self.path, text=True, capture_output=True,
                                  input=json.dumps({"tool_input": {"command": command},
                                                    "cwd": str(self.path)})).returncode
        self.assertEqual(guarded("git switch -c feature/ok"), 0)
        self.assertEqual(guarded("git switch -c unsupported"), 2)
        self.assertEqual(guarded("git push origin feature/demo"), 2)
        config = self.path / ".opencode/branch-rules.json"
        data = json.loads(config.read_text())
        data["delivery"]["allowUnprotected"] = True
        data["protected"].append("stable")
        config.write_text(json.dumps(data))
        for name in ("feature/demo", "misc/topic", "main", "master", "develop", "stable"):
            blocked = name not in ("feature/demo", "misc/topic")
            spec = "HEAD:refs/heads/" + name
            self.assertEqual(guarded("git push origin " + spec), 2 if blocked else 0, name)
            self.cmd("git", "push", "origin", spec, fail=blocked)
        self.assertEqual(guarded("git update-ref refs/heads/feature/demo HEAD"), 2)
        self.assertEqual(guarded("git push origin feature/demo && git switch -c unsupported"), 2)
        (self.path / ".opencode/branch-rules.json").unlink()
        self.assertEqual(guarded("git switch -c unsupported"), 0)
        standalone = self.path / "pb"
        shutil.copy(ROOT / "sync/files/.opencode/push-branch", standalone)
        self.cmd("bash", "./pb", "--force", fail=True)
        self.cmd("git", "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/" + self.target)
        self.cmd("bash", "./pb", fail=True)
        self.cmd("git", "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")
        self.cmd("git", "config", "push.followTags", "true")
        self.cmd("git", "tag", "-am", "release", "v1.0.0")
        self.cmd("bash", "./pb")
        self.assertFalse(self.cmd("git", "ls-remote", "--tags", "origin"))
        self.assertIn("refs/heads/" + self.target, self.cmd("git", "ls-remote", "origin"))
        self.cmd("git", "switch", "-q", "develop")
        self.cmd("bash", "./pb", fail=True)

    def test_installed_policy_and_project_threshold(self):
        installed = self.path / ".git/hooks/muagba-delivery/git-publication.json"
        self.assertEqual(installed.read_bytes(), (ROOT / "scripts/git-publication.json").read_bytes())
        self.assertEqual(installed.with_suffix(".schema.json").read_bytes(),
                         (ROOT / "scripts/git-publication.schema.json").read_bytes())
        config = self.path / ".opencode/branch-rules.json"
        data = json.loads(config.read_text())
        data["delivery"]["pushEveryTasks"] = 1
        config.write_text(json.dumps(data))
        self.cmd("git", "commit", "-qam", "publish each task")
        task = self.task(1)
        self.cmd("./.opencode/land", self.target, task)
        self.assertEqual(task.split("@")[1], self.cmd("git", "rev-parse", "HEAD^2"))
        self.assertEqual(self.cmd("git", "rev-parse", "HEAD") + "\trefs/heads/" + self.target,
                         self.cmd("git", "ls-remote", "--heads", "origin"))

    def test_project_task_leaf_is_defined_by_its_template(self):
        config = self.path / ".opencode/branch-rules.json"
        data = json.loads(config.read_text())
        data["branches"]["taskFeature"] = "task/feature/<key>/unit-<task>"
        config.write_text(json.dumps(data))
        self.cmd("git", "commit", "-qam", "custom task template")
        self.cmd("git", "branch", "task/feature/missing/unit-t001", fail=True)
        self.cmd("git", "branch", "task/feature/demo/t001", fail=True)
        branch = "task/feature/demo/unit-t001"
        self.cmd("git", "branch", branch, "develop", fail=True)
        self.cmd("git", "switch", "-qc", branch)
        self.cmd("git", "commit", "--allow-empty", "-qm", "task")
        reviewed = self.cmd("git", "rev-parse", "HEAD")
        self.cmd("git", "switch", "-q", self.target)
        self.cmd("./.opencode/land", self.target, f"{branch}@{reviewed}")
        self.assertEqual(self.cmd("git", "rev-parse", "HEAD^2"), reviewed)

    def test_task_leaf_does_not_require_a_task_placeholder(self):
        config = self.path / ".opencode/branch-rules.json"
        data = json.loads(config.read_text())
        data["branches"]["taskFeature"] = "task/feature/<key>/unit-<key>"
        config.write_text(json.dumps(data))
        self.cmd("git", "commit", "-qam", "task leaf with key")
        self.cmd("git", "branch", "task/feature/missing/unit-docs", fail=True)
        branch = "task/feature/demo/unit-docs"
        self.cmd("git", "branch", branch, "develop", fail=True)
        self.cmd("git", "branch", branch)

    def test_installed_hook_cannot_skip_parent_on_bad_task_kind(self):
        installed = self.path / ".git/hooks/muagba-delivery/git-publication.json"
        policy = json.loads(installed.read_text())
        for i, kinds in enumerate((["typo"], ["taskFix"], ["taskFeature", "taskFix", "typo"])):
            with self.subTest(kinds=kinds):
                installed.write_text(json.dumps({**policy, "taskKinds": kinds}))
                self.cmd("git", "branch", f"task/feature/missing/t0{i}1", fail=True)
                self.cmd("git", "branch", f"task/feature/demo/t0{i}2", fail=True)

    def test_installed_policy_rejects_duplicate_keys(self):
        installed = self.path / ".git/hooks/muagba-delivery/git-publication.json"
        original = installed.read_text()
        for key in ("defaultRemote", "verifiedPush"):
            with self.subTest(key=key):
                installed.write_text(original.replace(f'"{key}":', f'"{key}": "ignored", "{key}":'))
                self.cmd("git", "branch", f"feature/{key.lower()}", fail=True)

    def test_failed_publication_is_retried_without_rechecking(self):
        task = self.task(1)
        hook = self.path.parent / "remote/hooks/pre-receive"
        hook.write_text("#!/bin/sh\nexit 1\n")
        hook.chmod(0o755)
        self.cmd("./.opencode/land", self.target, task, "--final", fail=True)
        hook.unlink()
        self.cmd("./.opencode/push-branch", "--final")
        self.assertIn(self.cmd("git", "rev-parse", "HEAD"), self.cmd("git", "ls-remote", "origin"))
        self.assertEqual((self.path.parent / "checks").read_text().splitlines(),
                         ["SubagentStop", "--ready"])

    def test_offline(self):
        self.cmd("git", "remote", "remove", "origin")
        self.cmd("./.opencode/land", self.target, self.task(1), "--final")
        self.assertTrue((self.path / "1").is_file())

    def test_final_prepares_linked_receiver_before_ready(self):
        self.cmd("git", "remote", "remove", "origin")
        (self.path / ".gitignore").write_text(".env\n")
        (self.path / ".env").write_text("DEVELOPMENT=fixture\n")
        with (self.path / ".opencode/check.sh").open("a") as check:
            check.write('test -f .env || exit 11\n')
        self.cmd("git", "add", ".gitignore", ".opencode/check.sh")
        self.cmd("git", "commit", "-qm", "require env during check")
        task = self.task(1)
        receiver = self.path.parent / "receiver"
        self.cmd("git", "switch", "-q", "--detach")
        self.cmd("git", "worktree", "add", "-q", str(receiver), self.target)
        self.path = receiver
        self.assertFalse((receiver / ".env").exists())
        self.cmd("./.opencode/land", self.target, task, "--final")
        self.assertEqual((receiver / ".env").read_text(), "DEVELOPMENT=fixture\n")
        self.assertEqual((receiver.parent / "checks").read_text().splitlines(), ["SubagentStop", "--ready"])
        self.assertEqual(self.cmd("git", "ls-files", ".env"), "")


if __name__ == "__main__":
    unittest.main()
