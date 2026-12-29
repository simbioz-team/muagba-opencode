import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest
from jsonschema import Draft202012Validator


@pytest.fixture
def install(tmp_path):
    root = Path(__file__).resolve().parents[2]
    scripts = tmp_path / "plugin/scripts"
    scripts.mkdir(parents=True)
    for glob in ("*.sh", "*.py"):
        for src in (root / "scripts").glob(glob):
            shutil.copy(src, scripts)
    defaults = tmp_path / "plugin/src/permissions/defaults"
    shutil.copytree(root / "src/permissions/defaults", defaults)
    configuration = tmp_path / "plugin/src/configuration"
    configuration.mkdir()
    shutil.copy(root / "src/configuration/file_transaction.py", configuration)
    shutil.copy(root / "src/configuration/update-marker.json", configuration)
    project = tmp_path / "project"
    project.mkdir()
    subprocess.run(["git", "init", "-q"], cwd=project, check=True)
    (project / ".gitignore").write_text("*.data\n")
    (project / "db.data").touch()
    return scripts, project, defaults / "bash-policy.json"


def hook(install, value, code, file=False, env=None, reason=None):
    scripts, project, _ = install
    script, key = ("protect-paths.sh", "file_path") if file else ("guard-bash.sh", "command")
    result = subprocess.run(
        ["bash", scripts / script], cwd=project, capture_output=True, text=True, env=env,
        input=json.dumps({"cwd": str(project), "tool_input": {key: value}}), timeout=15,
    )
    assert result.returncode == code, result.stderr
    if reason:
        assert reason in result.stderr
    return result.stdout


@pytest.mark.parametrize("prefix", ["", "STATIC=1 "])
@pytest.mark.parametrize("quote", ["'", '"'])
def test_marker_membership_is_not_a_write(install, prefix, quote):
    report = prefix + f"python3 - <<'PY'\nprint('guards off marker', {quote}muagba-guards-off{quote} in text)\nPY"
    hook(install, report, 0)
    hook(install, report + "\ntouch .git/muagba-guards-off", 2)
    hook(install, report.replace("print(", "open('muagba-guards-off', 'w'); print("), 2)
    hook(install, report.replace(" in text", ".touch()"), 2)
    hook(install, report.replace("print(", "open("), 2)


def test_many_deletions(install):
    command = "rm " + " ".join(f"absent-{i}" for i in range(350))
    hook(install, command + " && git reset --hard", 2, reason="жёсткий сброс дерева")
    hook(install, command, 0)
    hook(install, command + " db.data .muagba/permissions", 2, reason="удаление защищённого пути")


def test_batch_uses_target_owner(install):
    child = install[1] / "nested/.opencode"
    child.mkdir(parents=True)
    (child / "protected-paths.txt").write_text("private\n")
    hook(install, "rm private nested/public", 0)
    hook(install, "rm db.data private nested/public nested/private", 2, reason="пути 'nested/private'")
    hook(install, "echo x > private; echo x > nested/private", 2, reason="путь 'nested/private'")


@pytest.mark.parametrize("command", ["echo x >", "rm"])
def test_off_stops_at_project_boundary(install, command):
    _, project, _ = install
    (project / ".git/muagba-guards-off").touch()
    other = project.parent / "other"
    subprocess.run(["git", "init", "-q", other], check=True)
    for root in (project, other):
        (root / ".opencode").mkdir()
        (root / ".opencode/protected-paths.txt").write_text("private\n")
    hook(install, f"{command} private", 0)
    mixed = "rm private ../other/private" if command == "rm" else "echo x > private; echo x > ../other/private"
    hook(install, mixed, 2, reason="../other/private")
    hook(install, f"{command} {other}/private", 2, reason=str(other / "private"))
    hook((install[0], other, install[2]), f"{command} ../project/private", 0)
    (project / "alias").symlink_to(other, target_is_directory=True)
    hook(install, f"{command} alias/private", 2, reason="alias/private")
    (project / "shortcut").symlink_to(other / "private")
    hook(install, f"{command} shortcut", 0 if command == "rm" else 2)
    for path in ("../other/private", "alias/private", "shortcut"):
        hook(install, path, 2, file=True)
    hook(install, "alias/public", 0, file=True)
    if command == "rm":
        (other / ".gitignore").write_text("*.data\n")
        (other / "db.data").touch()
        answer = hook(install, "rm db.data ../other/db.data", 0)
        assert json.loads(answer)["hookSpecificOutput"]["permissionDecision"] == "ask"
    config = json.loads(install[2].read_text())
    config["skipWhenOff"].remove("delete" if command == "rm" else "write")
    install[2].write_text(json.dumps(config))
    hook(install, f"{command} private", 0)
    (project / ".git/muagba-guards-off").unlink()
    hook(install, f"{command} private", 2)


@pytest.mark.parametrize("kind", ["symlink", "hardlink", "parent", "dangling", "missing"])
def test_frame_restores_only_local_files(install, kind):
    scripts, project, _ = install
    repo = Path(__file__).resolve().parents[2]
    shutil.copytree(repo / "sync", scripts.parent / "sync")
    (project / ".opencode").mkdir()

    def run(script, *args):
        return subprocess.run(["python3", scripts / script, *args], cwd=project, check=True,
                              input=json.dumps({"cwd": str(project)}), text=True, capture_output=True)

    run("template_sync.py")
    managed = project / ".opencode/guards"
    original = managed.read_bytes()
    managed.unlink()
    foreign = project.parent / "foreign"
    if kind == "parent":
        managed.parent.rename(foreign)
        managed.parent.symlink_to(foreign, target_is_directory=True)
        foreign = foreign / managed.name
    if kind != "dangling":
        foreign.write_text("untouched")
        foreign.chmod(0o600)
    if kind in ("symlink", "dangling"):
        managed.symlink_to(foreign)
    if kind == "hardlink":
        managed.hardlink_to(foreign)
    result = run("frame_lock.py", "guard")
    if kind == "missing":
        assert managed.read_bytes() == original and os.access(managed, os.X_OK)
    else:
        assert not result.stdout
    if kind == "dangling":
        assert not foreign.exists()
    else:
        assert foreign.read_text() == "untouched" and foreign.stat().st_mode & 0o777 == 0o600


def test_source_identity_and_missing_document(install):
    scripts, project, policy = install
    repo = Path(__file__).resolve().parents[2]
    shutil.copytree(repo / "sync", scripts.parent / "sync")
    (project / "scripts").mkdir()
    (project / ".opencode").mkdir()
    nested = project / "template/.opencode"
    nested.mkdir(parents=True)
    (nested / "protected-paths.txt").write_text("private\n")
    package = project / "package.json"
    package.write_text('{"name":"ordinary"}')
    hook(install, "template/private", 2, file=True)
    hook(install, "echo x > template/private", 2)

    def run(script, *args):
        subprocess.run(["python3", scripts / script, *args], cwd=project, check=True,
                       input=json.dumps({"cwd": str(project)}), text=True, capture_output=True)

    doc = project / "AGENTS.md"
    doc.write_text("local\n")
    run("template_sync.py")
    assert "muagba:begin" in doc.read_text()
    doc.unlink()
    managed = project / ".opencode/check-run.sh"
    original = managed.read_bytes()
    managed.write_text("changed")
    run("frame_lock.py", "guard")
    assert managed.read_bytes() == original and not doc.exists()
    run("template_sync.py", "--force")
    assert not doc.exists()
    foreign = project / "foreign.md"
    foreign.write_text("foreign\n")
    doc.symlink_to(foreign)
    run("frame_lock.py", "guard")
    run("template_sync.py", "--force")
    assert foreign.read_text() == "foreign\n"
    doc.unlink()
    doc.hardlink_to(foreign)
    run("frame_lock.py", "guard")
    assert foreign.read_text() == "foreign\n"
    doc.unlink()
    package.write_bytes((repo / "package.json").read_bytes())
    hook(install, "template/private", 0, file=True)
    managed.write_text("source")
    run("frame_lock.py", "guard")
    assert managed.read_text() == "source"
    config = json.loads(policy.read_text())
    config["source"]["packageName"] = "different"
    policy.write_text(json.dumps(config))
    hook(install, "template/private", 2, file=True)
    run("frame_lock.py", "guard")
    assert managed.read_bytes() == original
    (project / ".git/muagba-guards-off").touch()
    managed.write_text("off")
    run("frame_lock.py", "guard")
    assert managed.read_text() == "off"
    config["skipWhenOff"].remove("frame")
    policy.write_text(json.dumps(config))
    run("frame_lock.py", "guard")
    assert managed.read_text() == "off"
    (project / ".git/muagba-guards-off").unlink()
    run("frame_lock.py", "guard")
    assert managed.read_bytes() == original


def test_legacy_template_and_missing_protected_document(install):
    _, project, _ = install
    nested = project / "template/.opencode"
    nested.mkdir(parents=True)
    (nested / "protected-paths.txt").write_text("docs/constitution.md\n")
    for package in ('{}', '{"name":"muagba-opencode"}', 'not json'):
        (project / "package.json").write_text(package)
        hook(install, "template/docs/constitution.md", 2, file=True)
    (project / "plugins/muagba-base").mkdir(parents=True)
    hook(install, "template/docs/constitution.md", 0, file=True)
    assert not (project / "template/docs").exists()


def test_off_branch_policy(install):
    scripts, project, policy = install
    (project / ".git/muagba-guards-off").touch()
    (project / ".opencode").mkdir()
    shutil.copy(Path(__file__).resolve().parents[2] / "template/.opencode/branch-rules.json",
                project / ".opencode")

    def check():
        return subprocess.run(
            ["bash", scripts / "branch_guard.sh"], cwd=project, text=True, capture_output=True,
            input=json.dumps({"cwd": str(project), "tool_input": {"command": "git switch -c invalid"}}),
        ).returncode

    assert check() == 0
    config = json.loads(policy.read_text())
    config["skipWhenOff"].remove("branch")
    policy.write_text(json.dumps(config))
    assert check() == 0
    (project / ".git/muagba-guards-off").unlink()
    assert check() == 2


@pytest.mark.parametrize(("stage", "value", "file"), [
    ("all", "git reset --hard", False),
    ("all", ".env", True),
    ("cwd", "echo safe", False),
    ("cwd", "safe", True),
    ("abspath", "safe", True),
    ("permissionDecisionReason", "rm db.data", False),
    ("write_targets.py", "echo safe", False),
    ("rm_targets.py", "echo safe", False),
    ("cmd_danger.py", "echo safe", False),
    ("worktree_danger.py", "echo safe", False),
    ("heavy_guard.py", "echo safe", False),
    ("rm_danger.py", "echo safe", False),
    ("bash_policy.py", "safe", True),
    ("delete", "rm db.data", False),
    ("write", "echo x > .muagba/permissions", False),
])
def test_python_failure(install, stage, value, file):
    scripts, _, _ = install
    shim = scripts / "python3"
    shim.write_text("""#!/bin/bash
if [[ "$FAIL" == all || "${1##*/}" == "$FAIL" ||
      ( "${1##*/}" == bash_policy.py && "$2" == "$FAIL" ) ||
      ( "$1" == -c && ( "$3" == "$FAIL" || "$2" == *"$FAIL"* ) ) ]]; then
    if [[ "$FAIL" == permissionDecisionReason || "$FAIL" == abspath ]]; then
        printf 'partial'
    fi
    exit 127
fi
exec "$REAL" "$@"
""")
    shim.chmod(0o755)
    env = dict(os.environ, PATH=f"{scripts}:{os.environ['PATH']}", FAIL=stage, REAL=shutil.which("python3"))
    assert hook(install, value, 2, file=file, env=env) == ""


def test_isolated_rules(install):
    path = install[2]
    assert json.loads(hook(install, "rm db.data", 0))["hookSpecificOutput"]["permissionDecision"] == "ask"
    hook(install, "rm db.data && git reset --hard", 2)
    hook(install, "chmod -R 755 x", 0)
    hook(install, ".env", 2, file=True)
    hook(install, "echo x > .env", 0)
    config = json.loads(path.read_text())
    config["artifacts"]["files"].append("*.data")
    config["commands"][0]["all"][1].append("755")
    config["paths"]["fallback"].append("shell")
    path.write_text(json.dumps(config))
    assert hook(install, "rm db.data", 0) == ""
    hook(install, "chmod -R 755 x", 2)
    hook(install, "echo x > .env", 2)


def test_distribution_schema(install):
    schema_file = Path(__file__).resolve().parents[2] / "src/permissions/bash-policy.schema.json"
    schema = json.loads(schema_file.read_text())
    Draft202012Validator.check_schema(schema)
    validator = Draft202012Validator(schema)
    path = install[2]
    original = json.loads(path.read_text())
    validator.validate(original)
    for section in original:
        assert not validator.is_valid({k: v for k, v in original.items() if k != section})
    for change in (
        {"version": 2},
        {"skipWhenOff": ["unknown"]},
        {"skipWhenOff": ["heavy"]},
        {"source": {**original["source"], "template": "../template"}},
        {"owner": {**original["owner"], "directory": "/absolute"}},
        {"recursive": {**original["recursive"], "maxDepth": -1}},
        {"commands": [{**original["commands"][0], "message": ["missing hint"]}]},
        {"paths": {**original["paths"], "extra": True}},
    ):
        invalid = {**original, **change}
        assert not validator.is_valid(invalid)
        path.write_text(json.dumps(invalid))
        hook(install, "echo safe", 2)


def test_off_disables_all_command_checks_until_on(install):
    _, project, path = install
    (project / ".git/muagba-guards-off").touch()
    (project / ".opencode").mkdir()
    (project / ".opencode/heavy-commands").write_text("jest\n")
    hook(install, "git reset --hard", 0)
    hook(install, "rm -rf /usr", 0)
    hook(install, "python frame_lock.py unlock", 0)
    hook(install, "./.opencode/guards off", 0)
    hook(install, "node -e \"require('jest')\"", 0)
    hook(install, "npx jest", 0)
    hook(install, "cat jest", 0)
    hook(install, "rm -rf /tmp/build", 0)
    config = json.loads(path.read_text())
    config["skipWhenOff"].remove("commands")
    config["heavy"]["readers"].remove("cat")
    config["recursive"]["maxDepth"] = 2
    config["machine"]["executables"].append("other-node")
    config["locks"]["frame-unlock"][0] = "frame"
    path.write_text(json.dumps(config))
    hook(install, "git reset --hard", 0)
    (project / ".git/muagba-guards-off").unlink()
    for cmd in ("git reset --hard", "cat jest", "rm -rf /tmp/build",
                "other-node -e \"require('jest')\"", "frame unlock"):
        hook(install, cmd, 2)


def test_worktree_state(install):
    _, project, path = install
    cmd = "git worktree remove -f ."
    hook(install, cmd, 2)
    (project / ".gitignore").unlink()
    (project / "db.data").unlink()
    hook(install, cmd, 0)
    config = json.loads(path.read_text())
    config["worktree"]["denyRemove"].append("clean")
    path.write_text(json.dumps(config))
    hook(install, cmd, 2)


def test_unknown_once_and_symlink(install):
    _, project, path = install
    (project / ".opencode").mkdir()
    (project / ".opencode/protected-paths.txt").write_text("+first\n")
    hook(install, "first", 0, file=True)
    (project / "first").symlink_to("missing")
    hook(install, "first", 2, file=True)
    hook(install, "echo x > first", 0)
    computed = "python3 - <<'PY'\np = 'first'\nopen(p, 'w')\nPY"
    hook(install, computed, 0)
    config = json.loads(path.read_text())
    config["paths"]["linkCounts"].append("shell")
    config["paths"]["allowUnknownOnce"] = False
    path.write_text(json.dumps(config))
    hook(install, "echo x > first", 2)
    hook(install, computed, 2)


@pytest.mark.parametrize("bad", [None, "{", "{}", "invalid-regex", "wrong-type", "empty-commands", "unknown"])
def test_invalid_policy_denies(install, bad):
    path = install[2]
    if bad is None:
        path.unlink()
    elif bad in ("invalid-regex", "wrong-type", "empty-commands", "unknown"):
        config = json.loads(path.read_text())
        if bad == "invalid-regex":
            config["machine"]["patterns"][0] = "["
        elif bad == "wrong-type":
            config["recursive"]["maxDepth"] = True
        elif bad == "empty-commands":
            config["commands"] = []
        else:
            config["commands"][0]["typo"] = True
        path.write_text(json.dumps(config))
    else:
        path.write_text(bad)
    hook(install, "echo safe", 2)
    hook(install, "safe", 2, file=True)
