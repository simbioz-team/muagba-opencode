import json
from hashlib import sha256
import os
from pathlib import Path
import shutil
import subprocess
import sys

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from src.checks.update_lock import PENDING, lock_directory  # noqa: E402

ENV = {**os.environ, "MUAGBA_PLUGIN_ROOT": str(ROOT)}


def git(root, *args):
    return subprocess.check_output(
        ["git", "-c", "user.name=Check Fixture", "-c", "user.email=checks@example.invalid", *args],
        cwd=root,
    )


def run(root, *args, status=0):
    output = subprocess.run(
        [sys.executable, "-B", "-m", "src.checks.update", "--project", root, *args],
        cwd=ROOT, env=ENV, text=True, capture_output=True,
    )
    assert output.returncode == status, output.stderr
    return json.loads(output.stdout) if not status else output.stderr


def files(root, include_git=False):
    return {
        str(path.relative_to(root)): (path.read_bytes(), path.stat().st_mode)
        for path in root.rglob("*")
        if path.is_file() and (include_git or ".git" not in path.relative_to(root).parts)
    }


def launcher(root, *args, status=0, event=""):
    output = subprocess.run(
        [root / ".opencode" / "check.sh", *args], cwd=root,
        env={**ENV, "MUAGBA_GATE_EVENT": event}, text=True, capture_output=True,
    )
    assert output.returncode == status, output.stderr
    return output.stdout if not status else output.stderr


@pytest.fixture
def legacy(tmp_path):
    project = tmp_path / "project with spaces"
    project.mkdir()
    git(project, "init", "-q")
    script = project / ".opencode/check.sh"
    script.parent.mkdir()
    script.write_text("#!/usr/bin/env bash\nif [[ ${1:-} == --ready ]]; then\n  echo READY\nelse\n  echo OLD\nfi\n")
    script.chmod(0o751)
    git(project, "add", ".")
    git(project, "commit", "-qm", "Legacy project")
    return project


@pytest.fixture
def draft(tmp_path):
    directory = tmp_path / "draft"
    directory.mkdir()
    (directory / "checks.yaml").write_text(
        '# Keep this comment.\nunit:\n  command: [bash, -c, "echo NEW"]\n'
        '  timeout: 20\n  kind: test\n  severity: blocking\n  reuse: false\n  paths: ["src/**"]\n',
    )
    (directory / "groups.yaml").write_text("quick: [unit]\nready: [unit]\nfull: [unit]\n")
    return directory


def transition(project, draft=None):
    choices = ["--overrides", draft, "--changed", "src/case.py"] if draft else []
    preview = run(project, "preview", *choices)
    result = run(project, "apply", *choices, "--confirm", preview["approval"])
    assert result["status"] == "applied"
    return preview


def test_preview_is_read_only_and_switches_normal_entry_points(legacy, draft):
    before = files(legacy, include_git=True)
    preview = run(legacy, "preview", "--overrides", draft, "--changed", "src/case.py")
    assert preview["before"]["unresolved"][0]["line"] == 2
    assert preview["before"]["groups"]["ready"] == [2]
    assert preview["after"]["checks"]["unit"]["reuse"] is False
    entries = preview["after"]["routes"]["workflow/agent_turn_completed"]
    assert entries["выбранные пути"]["checks"][0]["selected"]
    assert not entries["без изменений"]["checks"][0]["selected"]
    assert files(legacy, include_git=True) == before
    assert launcher(legacy, "--ready").strip() == "READY"
    assert "не подтверждён" in run(legacy, "apply", "--confirm", "incorrect", status=2)
    assert files(legacy, include_git=True) == before
    transition(legacy, draft)
    assert (legacy / ".opencode/check-legacy.sh").stat().st_mode & 0o777 == 0o751
    assert (legacy / ".muagba/checks/checks.yaml").read_bytes() == (draft / "checks.yaml").read_bytes()
    assert json.loads(launcher(legacy, "--explain-json"))["event"] == "manual"
    assert json.loads(launcher(legacy, "--explain-json", event="SubagentStop"))["event"] == "agent_turn_completed"
    assert json.loads(launcher(legacy, "--ready", "--explain-json"))["event"] == "task_completed"
    assert "NEW" in launcher(legacy)
    approved = run(legacy, "preview-rollback")
    assert run(legacy, "rollback", "--confirm", approved["approval"])["status"] == "rolled_back"
    assert files(legacy) == {path: image for path, image in before.items() if not path.startswith(".git/")}
    assert launcher(legacy).strip() == "OLD"


def test_changed_draft_and_existing_override_conflicts(legacy, draft):
    preview = run(legacy, "preview", "--overrides", draft)
    with (draft / "checks.yaml").open("a") as stream:
        stream.write("# Since preview.\n")
    original = files(legacy, include_git=True)
    assert "план изменился" in run(
        legacy, "apply", "--overrides", draft, "--confirm", preview["approval"], status=2,
    ).lower()
    assert files(legacy, include_git=True) == original
    output = legacy / ".muagba/checks"
    output.mkdir(parents=True)
    (output / "checks.yaml").write_text("# User notes.\n{}")
    conflict = run(legacy, "preview", "--overrides", draft, status=2)
    assert "объедините их вручную" in conflict and "# User notes." in conflict and "# Since preview." in conflict


def test_common_switch_disables_planner_until_owner_confirms_update(legacy, draft):
    transition(legacy, draft)
    config = legacy / ".muagba/config.yaml"
    prior = "# User setting\nmechanisms:\n  checks: legacy\n"
    config.write_text(prior)
    assert "YAML-планировщик отключён" in launcher(legacy, "--ready", status=2)
    plan = run(legacy, "preview")
    assert config.read_text() == prior
    change = next(file for file in plan["files"] if file["path"] == ".muagba/config.yaml")
    assert "checks: planner" in change["newText"] and "# User setting" in change["newText"]
    run(legacy, "apply", "--confirm", plan["approval"])
    assert json.loads(launcher(legacy, "--ready", "--explain-json"))["event"] == "task_completed"
    rollback = run(legacy, "preview-rollback")
    run(legacy, "rollback", "--confirm", rollback["approval"])
    assert config.read_text() == prior


def test_update_preserves_overrides_and_rollback_conflict_writes_nothing(legacy, draft):
    transition(legacy, draft)
    project = legacy / ".muagba"
    base = project / "defaults/checks/workflow.yaml"
    base.write_text(base.read_text().replace("group: quick", "group: full"))
    manifest_path = project / "manifest.json"
    manifest = json.loads(manifest_path.read_bytes())
    manifest["managedFiles"]["defaults/checks/workflow.yaml"] = sha256(base.read_bytes()).hexdigest()
    manifest_path.write_text(json.dumps(manifest))
    changed_before = files(legacy)
    report = run(legacy, "preview")
    turns = "workflow/agent_turn_completed"
    assert report["before"]["routes"][turns]["вся группа"]["group"] == "full"
    assert report["after"]["routes"][turns]["вся группа"]["group"] == "quick"
    assert run(legacy, "apply", "--confirm", report["approval"])["status"] == "applied"
    assert (project / "checks/checks.yaml").read_bytes() == (draft / "checks.yaml").read_bytes()
    repeat = run(legacy, "preview")
    assert repeat["files"] == []
    assert run(legacy, "apply", "--confirm", repeat["approval"]) == {"status": "unchanged"}

    token = run(legacy, "preview-rollback")["approval"]
    approved_base = base.read_bytes()
    base.write_bytes(approved_base + b"# changed")
    modified = files(legacy, include_git=True)
    assert "файл изменился" in run(legacy, "rollback", "--confirm", token, status=2)
    assert files(legacy, include_git=True) == modified
    base.write_bytes(approved_base)
    assert run(legacy, "rollback", "--confirm", token)["status"] == "rolled_back"
    assert files(legacy) == changed_before


def interrupt(root, stopped_path, *command_args):
    command = """
import os
import sys
from src.checks import update
stopped_path = sys.argv.pop(1)
replace = update.replace
def interrupted(fd, path, *args):
    replace(fd, path, *args)
    if path == stopped_path:
        os._exit(73)
update.replace = interrupted
sys.exit(update.main(sys.argv[1:]))
"""
    exit_code = subprocess.call(
        [sys.executable, "-Bc", command, stopped_path, "--project", root, *command_args],
        cwd=ROOT, env=ENV,
    )
    assert exit_code == 73


def test_interrupted_apply_refuses_to_launch_recovers_and_preserves_conflict(legacy, draft):
    before = files(legacy)
    token = run(legacy, "preview", "--overrides", draft)["approval"]
    interrupt(legacy, ".muagba/defaults/checks/checks.yaml", "apply", "--overrides", draft, "--confirm", token)
    admin = legacy / ".git"
    assert (admin / PENDING).is_file()
    assert "незавершённое обновление" in launcher(legacy, "--plan-json", status=2)
    base = legacy / ".muagba/defaults/checks/checks.yaml"
    old_intermediate = base.read_bytes()
    base.write_bytes(b"# changed after interruption")
    modified = files(legacy, include_git=True)
    assert "посторонняя правка" in run(legacy, "recover", status=2)
    assert files(legacy, include_git=True) == modified
    base.write_bytes(old_intermediate)
    assert run(legacy, "recover")["status"] == "recovered"
    assert not (admin / PENDING).exists()
    assert files(legacy) == before
    assert launcher(legacy).strip() == "OLD"


@pytest.mark.parametrize("committed", [False, True])
def test_unified_update_fences_check_reader_and_migration_after_process_exit(legacy, draft, tmp_path, committed):
    transition(legacy, draft)
    state = tmp_path / "xdg"
    env = {**ENV, "XDG_STATE_HOME": str(state)}
    checks = legacy / ".muagba/checks/checks.yaml"
    before = checks.read_bytes()
    after = before.replace(b"echo NEW", b"echo UPDATED")
    module = (ROOT / "src/configuration/update-store.ts").as_uri()
    script = f"""
        import fs from "node:fs"
        import {{commitChanges}} from {json.dumps(module)}
        const rename = fs.renameSync
        const unlink = fs.unlinkSync
        fs.renameSync = (src,dst) => {{
          rename(src,dst)
          if (!{json.dumps(committed)} && dst.endsWith("/checks.yaml")) process.exit(73)
        }}
        fs.unlinkSync = file => {{
          unlink(file)
          if ({json.dumps(committed)} && /\\/[a-f0-9]{{64}}\\.json$/.test(file)) process.exit(73)
        }}
        commitChanges({json.dumps(str(legacy))},[{{
          path: ".muagba/checks/checks.yaml", before: {json.dumps(before.decode())}, after: {json.dumps(after.decode())}
        }}])
    """
    failed = subprocess.run(["node", "--input-type=module", "-e", script], env=env, capture_output=True)
    assert failed.returncode == 73, failed.stderr.decode()
    assert checks.read_bytes() == after
    expected_error = "Незавершённое обновление MUAGBA"
    assert expected_error in launcher(legacy, "--plan-json", status=2)
    for action in ("preview", "recover"):
        assert expected_error in run(legacy, action, status=2)
    assert checks.read_bytes() == after

    recover = f"import {{recoverChanges}} from {json.dumps(module)}; recoverChanges({json.dumps(str(legacy))})"
    foreign = subprocess.run(["node", "--input-type=module", "-e", recover],
                             env={**env, "XDG_STATE_HOME": str(tmp_path / "foreign")}, capture_output=True)
    assert foreign.returncode and expected_error in foreign.stderr.decode()
    subprocess.run(["node", "--input-type=module", "-e", recover], env=env, check=True)
    assert checks.read_bytes() == (after if committed else before)
    assert json.loads(launcher(legacy, "--explain-json"))["event"] == "manual"
    assert run(legacy, "preview")["files"] == []


def test_interrupted_rollback_restores_applied_profile_and_can_retry(legacy, draft):
    transition(legacy, draft)
    installed = files(legacy)
    token = run(legacy, "preview-rollback")["approval"]
    interrupt(legacy, ".muagba/defaults/checks/groups.yaml", "rollback", "--confirm", token)
    assert "незавершённое обновление" in launcher(legacy, "--ready", status=2)
    assert run(legacy, "recover")["status"] == "recovered"
    assert files(legacy) == installed
    assert run(legacy, "rollback", "--confirm", token)["status"] == "rolled_back"
    assert launcher(legacy).strip() == "OLD"


def test_linked_tree_uses_its_profile_and_updates_share_a_lock(legacy, draft, tmp_path):
    transition(legacy, draft)
    git(legacy, "add", ".")
    git(legacy, "commit", "-qm", "Install profile")
    linked = tmp_path / "linked"
    git(legacy, "worktree", "add", "--detach", linked)
    own = linked / ".muagba/checks/checks.yaml"
    own.write_text(own.read_text().replace("echo NEW", "echo LINKED"))
    assert "LINKED" in launcher(linked)
    assert "NEW" in launcher(legacy)
    token = run(linked, "preview")["approval"]
    with lock_directory(legacy / ".git", exclusive=True):
        assert "уже выполняется" in run(linked, "apply", "--confirm", token, status=2)
    assert run(linked, "apply", "--confirm", token) == {"status": "unchanged"}
    assert "LINKED" in launcher(linked)
    assert "NEW" in launcher(legacy)


def test_refuses_symlink_inputs_and_broken_registered_profile(legacy, draft, tmp_path):
    external = tmp_path / "unrelated"
    external.mkdir()
    (legacy / ".muagba").symlink_to(external, target_is_directory=True)
    run(legacy, "preview", status=2)
    assert list(external.iterdir()) == []
    (legacy / ".muagba").unlink()
    transition(legacy, draft)
    (legacy / ".muagba/defaults/checks/checks.yaml").unlink()
    assert "базовые настройки" in launcher(legacy, "--plan-json", status=2)
    run(legacy, "preview", status=2)


def test_refuses_unknown_resolver_without_executing_or_replacing_it(legacy):
    resolver = legacy / ".opencode/plugin-root"
    resolver.write_text("#!/usr/bin/env bash\ntouch ran-resolver\n")
    resolver.chmod(0o755)
    before = files(legacy, include_git=True)
    assert "отличается от штатного" in run(legacy, "preview", status=2)
    assert files(legacy, include_git=True) == before


def test_refuses_a_resolver_pointing_at_another_installation(legacy, tmp_path):
    shutil.copy2(ROOT / "template/.opencode/plugin-root", legacy / ".opencode/plugin-root")
    stale = tmp_path / "old-package"
    (stale / "scripts").mkdir(parents=True)
    (stale / "scripts/night_switch.py").touch()
    (legacy / ".opencode/muagba-root").write_text(f"{stale}\n")
    before = files(legacy, include_git=True)
    assert f"выбирает пакет {stale}" in run(legacy, "preview", status=2)
    assert files(legacy, include_git=True) == before


def test_transition_uses_the_verified_installed_package_without_an_environment_override(legacy, draft):
    (legacy / ".opencode/muagba-root").write_text(f"{ROOT}\n")
    resolver = legacy / ".opencode/plugin-root"
    original = (ROOT / "tests/fixtures/checks/legacy-plugin-root").read_bytes()
    resolver.write_bytes(original)
    resolver.chmod(0o755)
    report = transition(legacy, draft)
    assert report["runtime"] == {"package": str(ROOT), "source": "plugin-root"}
    assert any(item["path"] == ".opencode/plugin-root" for item in report["files"])
    environment = {key: value for key, value in ENV.items() if key != "MUAGBA_PLUGIN_ROOT"}
    output = subprocess.run([legacy / ".opencode/check.sh", "--explain-json"], cwd=legacy, env=environment,
                            text=True, capture_output=True)
    assert output.returncode == 0, output.stderr
    assert json.loads(output.stdout)["codeConfigured"]
    token = run(legacy, "preview-rollback")["approval"]
    run(legacy, "rollback", "--confirm", token)
    assert resolver.read_bytes() == original


@pytest.mark.parametrize("edit", ["after-journal", "first-project-write"])
def test_rollback_preserves_all_other_paths_when_user_edits_during_apply(legacy, draft, edit):
    transition(legacy, draft)
    token = run(legacy, "preview-rollback")["approval"]
    before = files(legacy, include_git=True)
    command = """
import sys
from pathlib import Path
from src.checks import update
edit = sys.argv.pop(1)
launcher = Path(sys.argv[2]) / ".opencode/check.sh"
replace = update.replace
edited = False
def concurrent_edit(fd, path, *args):
    global edited
    during_journal = path == update.PENDING
    if during_journal:
        replace(fd, path, *args)
    if not edited and during_journal == (edit == "after-journal"):
        with launcher.open("ab") as stream:
            stream.write(b"# user edit after journal\\n")
        edited = True
    if not during_journal:
        replace(fd, path, *args)
update.replace = concurrent_edit
sys.exit(update.main(sys.argv[1:]))
"""
    result = subprocess.run(
        [sys.executable, "-Bc", command, edit, "--project", legacy, "rollback", "--confirm", token],
        cwd=ROOT, env=ENV, capture_output=True, text=True,
    )
    assert result.returncode == 2 and "файл изменился" in result.stderr
    expected, mode = before[".opencode/check.sh"]
    before[".opencode/check.sh"] = (expected + b"# user edit after journal\n", mode)
    assert files(legacy, include_git=True) == before


def test_compensation_does_not_overwrite_a_file_created_after_comparison(legacy, draft):
    transition(legacy, draft)
    token = run(legacy, "preview-rollback")["approval"]
    command = """
import sys
from pathlib import Path
from src.checks import update
from src.configuration import file_transaction
project = Path(sys.argv[2])
launcher = project / ".opencode/check.sh"
manifest = project / ".muagba/manifest.json"
replace = update.replace
publish = file_transaction._publish_new
edited = False
def concurrent_launcher_edit(fd, path, *args):
    global edited
    if not edited and path != update.PENDING:
        launcher.write_bytes(launcher.read_bytes() + b"# owner edit\\n")
        edited = True
    replace(fd, path, *args)
def concurrent_manifest_edit(fd, draft, path):
    if path == "manifest.json":
        manifest.write_text("owner manifest")
    publish(fd, draft, path)
update.replace = concurrent_launcher_edit
file_transaction._publish_new = concurrent_manifest_edit
sys.exit(update.main(sys.argv[1:]))
"""
    result = subprocess.run(
        [sys.executable, "-Bc", command, "--project", legacy, "rollback", "--confirm", token],
        cwd=ROOT, env=ENV, capture_output=True, text=True,
    )
    assert result.returncode == 2 and "незавершённое обновление" in result.stderr
    assert (legacy / ".muagba/manifest.json").read_text() == "owner manifest"
    assert (legacy / ".opencode/check.sh").read_bytes().endswith(b"# owner edit\n")
    assert (legacy / ".git" / PENDING).is_file()
    before = files(legacy, include_git=True)
    run(legacy, "recover", status=2)
    assert files(legacy, include_git=True) == before


@pytest.mark.parametrize("partial", [False, True])
def test_cold_and_warm_launcher_keep_project_python_on_path(legacy, draft, tmp_path, partial):
    checks = draft / "checks.yaml"
    checks.write_text(checks.read_text().replace('[bash, -c, "echo NEW"]', '[python, --version]'))
    transition(legacy, draft)
    project_bin = legacy / ".venv/bin"
    project_bin.mkdir(parents=True)
    python = project_bin / "python"
    python.write_text("#!/usr/bin/env bash\necho project-python\n")
    python.chmod(0o755)
    package = tmp_path / "cold-package"
    shutil.copytree(ROOT / "src/checks", package / "src/checks", ignore=shutil.ignore_patterns("__pycache__"))
    shutil.copytree(ROOT / "src/configuration", package / "src/configuration", ignore=shutil.ignore_patterns("__pycache__"))
    shutil.copy2(ROOT / "package.json", package / "package.json")
    if partial:
        (package / ".venv/bin").mkdir(parents=True)
        incomplete = package / ".venv/bin/python"
        incomplete.write_text("#!/usr/bin/env bash\nexit 1\n")
        incomplete.chmod(0o755)
    uv = project_bin / "uv"
    uv.write_text(
        '#!/usr/bin/env bash\nset -eu\n[ "$1" = sync ]\n'
        'if [[ -d "$UV_PROJECT_ENVIRONMENT/bin" ]]; then\n'
        '  printf \'#!/usr/bin/env bash\\nexec "$TEST_VENV/bin/python" "$@"\\n\' > "$UV_PROJECT_ENVIRONMENT/bin/python"\n'
        'else\n  ln -s "$TEST_VENV" "$UV_PROJECT_ENVIRONMENT"\nfi\n',
    )
    uv.chmod(0o755)
    environment = {
        **ENV, "PATH": f"{project_bin}:{os.environ['PATH']}", "MUAGBA_PLUGIN_ROOT": str(package),
        "VIRTUAL_ENV": str(project_bin.parent), "TEST_VENV": sys.prefix,
    }
    for _ in range(2):
        output = subprocess.run([legacy / ".opencode/check.sh"], cwd=legacy, env=environment,
                                text=True, capture_output=True)
        assert output.returncode == 0, output.stderr
        assert "project-python" in output.stdout


def test_legacy_claude_only_restored(legacy):
    opencode = legacy / ".opencode"
    old = legacy / ".claude"
    opencode.rename(old)
    transition(legacy)
    assert "not_configured" == json.loads(launcher(legacy, "--explain-json"))["status"]
    token = run(legacy, "preview-rollback")["approval"]
    project_data = opencode / "new-settings"
    project_data.write_text("keep")
    before = files(legacy, include_git=True)
    assert "скрывает прежнюю точку" in run(legacy, "rollback", "--confirm", token, status=2)
    assert files(legacy, include_git=True) == before
    project_data.unlink()
    run(legacy, "rollback", "--confirm", token)
    assert not opencode.exists()
    assert (old / "check.sh").is_file()
