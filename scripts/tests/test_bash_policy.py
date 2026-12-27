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
        {"recursive": {**original["recursive"], "maxDepth": -1}},
        {"commands": [{**original["commands"][0], "message": ["missing hint"]}]},
        {"paths": {**original["paths"], "extra": True}},
    ):
        invalid = {**original, **change}
        assert not validator.is_valid(invalid)
        path.write_text(json.dumps(invalid))
        hook(install, "echo safe", 2)


def test_off_and_non_optional_checks(install):
    _, project, path = install
    (project / ".git/muagba-guards-off").touch()
    (project / ".opencode").mkdir()
    (project / ".opencode/heavy-commands").write_text("jest\n")
    hook(install, "git reset --hard", 0)
    hook(install, "rm -rf /usr", 2)
    hook(install, "python frame_lock.py unlock", 2)
    hook(install, "./.opencode/guards off", 2)
    hook(install, "node -e \"require('jest')\"", 2)
    hook(install, "npx jest", 2)
    hook(install, "cat jest", 0)
    hook(install, "rm -rf /tmp/build", 0)
    config = json.loads(path.read_text())
    config["skipWhenOff"].remove("commands")
    config["heavy"]["readers"].remove("cat")
    config["recursive"]["maxDepth"] = 2
    config["machine"]["executables"].append("other-node")
    config["locks"]["frame-unlock"][0] = "frame"
    path.write_text(json.dumps(config))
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
