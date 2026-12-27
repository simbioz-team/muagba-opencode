import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

import pytest


ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from src.checks.workflow import (  # noqa: E402
    changed_files, dependency_key, evidence_key, load_configuration, load_previous, matching_successes,
    run_checks, select_checks,
)


def test_documentation_pr_does_not_run_code_suites():
    configuration = load_configuration(ROOT)
    assert select_checks(configuration, "merge_to_develop", ["docs/workflow.md"]) == [
        "repository",
        "documentation",
    ]


def test_release_package_check_is_project_only_and_selected_only_for_release(tmp_path):
    configuration = load_configuration(ROOT)
    name = "release-package"
    regular = configuration["groups"]["full"]
    assert name not in regular
    assert select_checks(configuration, "scheduled", ["docs/workflow.md"]) == regular
    assert select_checks(configuration, "merge_to_main", ["docs/workflow.md"]) == [*regular, name]
    for event in set(configuration["workflow"]) - {"merge_to_main"}:
        assert name not in select_checks(configuration, event, ["unknown/path"])
    readiness = configuration["readiness"]
    assert configuration["groups"][readiness["release"]["group"]] == [*regular, name]
    for level in set(readiness) - {"release"}:
        assert name not in configuration["groups"][readiness[level]["group"]]
    assert configuration["checks"][name]["severity"] == "blocking"
    assert configuration["checks"][name]["reuse"] is False
    assert "opencode" in configuration["checks"][name]["requires"]

    installed = tmp_path / "installed"
    defaults = installed / ".muagba/defaults"
    shutil.copytree(ROOT / ".muagba/defaults", defaults)
    shutil.copy2(ROOT / ".muagba/manifest.json", installed / ".muagba/manifest.json")
    snapshot = load_configuration(installed)
    assert name not in snapshot["checks"]
    assert select_checks(snapshot, "merge_to_main") == snapshot["groups"]["full"] == regular
    assert snapshot["groups"][snapshot["readiness"]["release"]["group"]] == regular


def test_unknown_files_use_the_configured_group_and_ts_uses_affected_tests():
    configuration = load_configuration(ROOT)
    assert select_checks(configuration, "merge_to_develop", ["new-extension/file.txt"]) == configuration["groups"]["ready"]
    assert select_checks(configuration, "merge_to_develop", ["src/permissions.ts"]) == [
        "repository",
        "typescript",
        "lint",
        "node-tests",
    ]


def test_legacy_hook_and_setup_registry_are_checked_for_the_files_they_consume():
    configuration = load_configuration(ROOT)
    assert "shell-and-hooks" in select_checks(configuration, "merge_to_develop", [".claude/doc-config.json"])
    assert "shell-and-hooks" in select_checks(configuration, "merge_to_develop", ["src/tui.tsx"])
    assert {"documentation", "question-bank"} <= set(
        select_checks(configuration, "merge_to_develop", ["scripts/setup_state.py"]),
    )
    for path in ("night/base.json", "template/.opencode/opencode-night", "scripts/project-sandbox.py"):
        assert "node-tests" in select_checks(configuration, "merge_to_develop", [path])
    assert "python-tests" in select_checks(configuration, "merge_to_develop", ["template/.opencode/land"])
    assert "shell-and-hooks" in select_checks(configuration, "merge_to_develop", ["package.json"])


def test_branch_policy_python_suite_is_selected_for_both_ci_events():
    configuration = load_configuration(ROOT)
    for event in ("merge_to_develop", "merge_to_main"):
        for path in ("scripts/branch_policy.py", "scripts/test_branch_policy.py"):
            checks = select_checks(configuration, event, [path])
            assert checks.count("python-tests") == 1
            assert checks.count("shell-and-hooks") == 1


@pytest.mark.parametrize("filename", ["src/checks/schema.json", ".muagba/checks/checks.yaml"])
def test_planner_configuration_changes_select_the_python_suite(filename):
    assert "python-tests" in select_checks(load_configuration(ROOT), "merge_to_develop", [filename])


def test_addressed_plan_covers_exact_inputs_inside_its_group():
    configuration = {
        "workflow": {"test": {"group": "ready", "scope": "affected"}},
        "groups": {"ready": ["repo", "lint", "schema", "unit"]},
        "checks": {
            "repo": {},
            "lint": {"paths": ["packages/*/lint.py"]},
            "schema": {"paths": ["schemas/**"], "inputs": {"files": ["packages/a/deep/lint.py"]}},
            "unit": {"paths": ["tests/**"], "inputs": {"files": ["/outside"]}},
            "other-group": {"paths": ["other/**"]},
        },
    }
    assert select_checks(configuration, "test", []) == ["repo", "unit"]
    assert select_checks(configuration, "test", ["packages/a/deep/lint.py"]) == ["repo", "lint", "schema", "unit"]
    del configuration["checks"]["unit"]["inputs"]
    assert select_checks(configuration, "test", ["packages/a/deep/lint.py"]) == ["repo", "lint", "schema"]
    assert select_checks(configuration, "test", ["other/docs"]) == configuration["groups"]["ready"]


def test_changes_include_deleted_and_untracked_paths(tmp_path):
    subprocess.run(["git", "init", "-q", tmp_path], check=True)
    (tmp_path / "old.py").write_text("print('old')\n")
    (tmp_path / ".gitignore").write_text("ignored/\n")
    subprocess.run(["git", "-C", str(tmp_path), "add", "."], check=True)
    subprocess.run(
        ["git", "-C", str(tmp_path), "-c", "user.name=Test", "-c", "user.email=t@example.invalid",
         "commit", "-qm", "test"], check=True,
    )
    (tmp_path / "old.py").rename(tmp_path / "new.py")
    (tmp_path / "ignored").mkdir()
    (tmp_path / "ignored/report.json").write_text("{}")
    assert changed_files(tmp_path, "HEAD") == ["new.py", "old.py"]


def test_index_change_is_not_hidden_by_unstaged_undo(check_project):
    configure_check_project(check_project, {"test": check_command("-c", "pass")})
    file = check_project / "test_sample.py"
    original = file.read_bytes()
    file.write_bytes(original + b"\n# staged\n")
    subprocess.run(["git", "-C", check_project, "add", file], check=True)
    file.write_bytes(original)
    assert changed_files(check_project, "HEAD") == ["test_sample.py"]
    configuration = load_configuration(check_project)
    args = argparse.Namespace(event="test", level=None, base="HEAD")
    key = evidence_key(check_project, configuration, args, ["test_sample.py"])
    file.write_bytes(original + b"\n# other staged content\n")
    subprocess.run(["git", "-C", check_project, "add", file], check=True)
    file.write_bytes(original)
    assert evidence_key(check_project, configuration, args, ["test_sample.py"]) != key


def test_committed_change_is_not_hidden_by_staged_undo(check_project):
    root = check_project
    configure_check_project(root, {"test": check_command("-c", "pass")})

    def git(*args):
        return subprocess.check_output(
            ["git", "-c", "user.name=Test", "-c", "user.email=t@example.invalid", *args], cwd=root,
        ).decode().strip()

    base = git("rev-parse", "HEAD")
    file = root / "test_sample.py"
    original = file.read_bytes()
    file.write_bytes(original + b"\n# committed\n")
    git("add", file)
    git("commit", "-qm", "change")
    file.write_bytes(original)
    git("add", file)
    assert changed_files(root, base) == ["test_sample.py"]


def test_evidence_reuse_only_accepts_current_successes(tmp_path):
    subprocess.run(["git", "init", "-q", tmp_path], check=True)
    subprocess.run(
        ["git", "-C", str(tmp_path), "-c", "user.name=Test", "-c", "user.email=t@example.invalid",
         "commit", "-qm", "test", "--allow-empty"], check=True,
    )
    args = argparse.Namespace(event="merge_to_develop", level=None, base=None)
    configuration = {"checks": {}}
    old_key = evidence_key(tmp_path, configuration, args, None)
    report = tmp_path / ".git/report.json"
    passed = {
        "check": "good", "outcome": "passed", "code": 0, "blocking": True, "dependencies": {},
        "started_at": "2026-12-26T00:00:00+00:00", "duration_ms": 1, "severity": "blocking", "reason": None,
    }
    malformed = {key: value for key, value in passed.items() if key != "blocking"}
    report.write_text(json.dumps({"key": old_key, "checks": [
        passed, {**passed, "check": "bad", "outcome": "failed", "code": 1},
        {**passed, "check": "inconsistent", "code": 3}, {**malformed, "check": "missing-blocking"},
        {**passed, "check": "invalid-date", "started_at": "not-a-date"},
    ]}))
    assert list(matching_successes(load_previous(report), old_key)) == ["good"]
    (tmp_path / "new.py").write_text("print('new')\n")
    assert not matching_successes(load_previous(report), evidence_key(tmp_path, configuration, args, None))
    report.write_text(json.dumps({"key": old_key, "checks": [passed, {**passed, "outcome": "failed", "code": 1}]}))
    assert not matching_successes(load_previous(report), old_key)
    report.write_text("{")
    assert not matching_successes(load_previous(report), old_key)


def test_blocking_and_informational_checks_keep_their_actual_outcome(tmp_path):
    settings = {"checks": {
        "blocking": {
            "command": [sys.executable, "-c", "raise SystemExit('specific failure')"],
            "timeout": 1, "severity": "blocking",
        },
        "info": {"command": [str(tmp_path / "missing")], "timeout": 1, "severity": "informational"},
    }}
    results = run_checks(tmp_path, settings, ["blocking", "info"])
    assert [(result["outcome"], result["blocking"]) for result in results] == [
        ("failed", True), ("unavailable", False),
    ]
    assert "specific failure" in results[0]["reason"]


def test_installed_dependencies_invalidate_only_affected_results(tmp_path):
    modules = tmp_path / "node_modules"
    package = modules / "example"
    package.mkdir(parents=True)
    entry = package / "index.js"
    entry.write_text("export const ready = true\n")
    (modules / ".package-lock.json").write_text("{}")
    settings = {"checks": {
        "docs": {"command": [sys.executable, "-c", "pass"], "timeout": 1, "severity": "blocking"},
        "node": {
            "command": [sys.executable, "-c", "from pathlib import Path; Path('node_modules/example/index.js').read_text()"],
            "timeout": 1, "severity": "blocking", "requires": ["node"],
        },
    }}
    checks = ["docs", "node"]
    before = {"node": dependency_key(modules)}
    original = {record["check"]: record for record in run_checks(tmp_path, settings, checks, dependency_keys=before)}
    assert all(record["outcome"] == "passed" for record in original.values())
    assert all(record["reused"] for record in run_checks(tmp_path, settings, checks, original, before))
    entry.unlink()
    after = {"node": dependency_key(modules)}
    result = run_checks(tmp_path, settings, checks, original, after)
    assert result[0]["reused"]
    assert result[1]["outcome"] == "failed"
    assert "FileNotFoundError" in result[1]["reason"]


def test_dependency_fingerprint_includes_executable_permissions_and_venv_commands(tmp_path):
    modules = tmp_path / "node_modules"
    binaries = modules / ".bin"
    binaries.mkdir(parents=True)
    target = modules / "tool"
    target.write_text("#!/bin/sh\n")
    target.chmod(0o755)
    (binaries / "tool").symlink_to("../tool")
    allowed = dependency_key(modules)
    target.chmod(0o644)
    assert allowed and dependency_key(modules) != allowed

    venv = tmp_path / ".venv"
    (venv / "bin").mkdir(parents=True)
    script = venv / "bin/pytest"
    script.write_text("#!/bin/sh\n")
    before = dependency_key(venv)
    script.unlink()
    assert before and dependency_key(venv) != before


def test_timeout_keeps_partial_output_in_report_and_console(tmp_path, capsys):
    settings = {"checks": {"slow": {
        "command": [sys.executable, "-c", "import time; print('started-check', flush=True); time.sleep(10)"],
        "timeout": 1, "severity": "blocking",
    }}}
    [result] = run_checks(tmp_path, settings, ["slow"])
    assert result["outcome"] == "unavailable"
    assert "started-check" in result["reason"]
    assert "started-check" in capsys.readouterr().out


def test_private_input_timeout_preserves_status_without_publishing_partial_output(tmp_path, capsys):
    settings = {"checks": {"slow": {
        "command": [
            sys.executable, "-c",
            "import sys, time; print('private-out', flush=True); "
            "print('private-err', file=sys.stderr, flush=True); time.sleep(10)",
        ],
        "timeout": 1, "severity": "blocking", "inputs": {"env": ["CHECK_SECRET"]},
    }}}
    [result] = run_checks(tmp_path, settings, ["slow"])
    assert (result["outcome"], result["code"]) == ("unavailable", None)
    assert "таймаут" in result["reason"] and "вывод скрыт" in result["reason"]
    console = capsys.readouterr()
    for private in ("private-out", "private-err"):
        assert private not in result["reason"]
        assert private not in console.out + console.err


def test_bad_event_does_not_select_an_empty_success():
    with pytest.raises(KeyError):
        select_checks(load_configuration(ROOT), "unknown", ["docs/workflow.md"])


def test_default_hooks_groups_always_keep_the_repository_path_guard():
    configuration = load_configuration(ROOT)
    for group in configuration["groups"].values():
        if "shell-and-hooks" in group:
            assert "repository" in group
    assert not configuration["checks"]["repository"].get("paths")


@pytest.fixture
def check_project(tmp_path):
    root = tmp_path / "project"
    root.mkdir()
    subprocess.run(["git", "init", "-q", root], check=True)
    return root


def configure_check_project(root, checks, *, workflow=None):
    settings = {
        "config": {"version": 1},
        "checks": checks,
        "groups": {"test": list(checks)},
        "workflow": workflow if workflow is not None else {"test": {"group": "test", "scope": "affected"}},
        "readiness": {},
    }
    manifest = {
        "muagbaVersion": json.loads((ROOT / "package.json").read_text())["version"],
        "schemaVersions": {},
        "managedFiles": {},
    }
    defaults = root / ".muagba/defaults/checks"
    defaults.mkdir(parents=True)
    for name, value in settings.items():
        file = defaults / f"{name}.yaml"
        file.write_text(json.dumps(value), encoding="utf-8")
        filename = f"checks/{file.name}"
        manifest["schemaVersions"][filename] = 1
        manifest["managedFiles"][f"defaults/{filename}"] = sha256(file.read_bytes()).hexdigest()
    (root / ".muagba/manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    (root / "test_sample.py").write_text("def test_sample():\n    assert True\n", encoding="utf-8")
    (root / ".gitignore").write_text("__pycache__/\n.pytest_cache/\nlocal/\n.venv/\n", encoding="utf-8")
    subprocess.run(["git", "-C", root, "add", "."], check=True)
    subprocess.run(
        ["git", "-C", root, "-c", "user.name=Test", "-c", "user.email=t@example.invalid",
         "commit", "-qm", "test"], check=True,
    )


def cli(root, *args, event="test", env=None):
    return subprocess.run(
        [sys.executable, "-m", "src.checks.workflow", "--project", root, "--event", event, *args],
        cwd=ROOT, env=env, capture_output=True,
    )


def check_command(*args, **config):
    return {"command": [sys.executable, *args], "timeout": 15, "severity": "blocking", **config}


def read_report(path):
    return json.loads(path.read_text(encoding="utf-8"))


def test_structured_plan_explains_selection_without_executing(check_project):
    configure_check_project(check_project, {
        "tests": check_command("-c", "open('ran', 'w').close()", paths=["*.py"], kind="test"),
        "docs": check_command("-c", "raise SystemExit(4)", paths=["*.md"]),
    })
    (check_project / "new.py").touch()
    result = cli(check_project, "--base", "HEAD", "--explain-json")
    assert result.returncode == 0, result.stderr
    plan = json.loads(result.stdout)
    assert (plan["group"], plan["scope"], plan["changed"]) == ("test", "affected", ["new.py"])
    assert [(entry["check"], entry["reason"], entry["matched"]) for entry in plan["checks"]] == [
        ("tests", "affected", ["new.py"]), ("docs", "not-affected", []),
    ]
    assert plan["sources"]["checks"]["/tests/command"].endswith("defaults/checks/checks.yaml")
    assert not (check_project / "ran").exists()


def test_empty_applicable_plan_is_not_reported_as_passed(check_project, tmp_path):
    configure_check_project(check_project, {"test": check_command("-c", "raise SystemExit(4)", paths=["*.py"])})
    report = tmp_path / "report.json"
    result = cli(check_project, "--base", "HEAD", "--report", report)
    assert result.returncode == 0, result.stderr
    assert (read_report(report)["status"], read_report(report)["checks"]) == ("not_applicable", [])


def test_symbolic_link_to_external_input_is_not_filtered_by_git_paths(check_project, tmp_path):
    root = check_project
    target = tmp_path / "outside.txt"
    target.write_text("before")
    (root / "alias.txt").symlink_to(target)
    configure_check_project(root, {"outside": check_command(
        "-c", "pass", paths=["src/**"], inputs={"files": ["alias.txt"]},
    )})
    target.write_text("after")
    result = cli(root, "--base", "HEAD", "--explain-json")
    plan = json.loads(result.stdout)
    assert result.returncode == 0 and plan["changed"] == []
    assert [(entry["check"], entry["reason"]) for entry in plan["checks"]] == [("outside", "unproven-input")]


def test_changed_intermediate_link_cannot_hide_a_check(check_project):
    root = check_project
    (root / "redirects").mkdir()
    (root / "before.txt").write_text("before")
    (root / "after.txt").write_text("after")
    link = root / "redirects/current.txt"
    link.symlink_to("../before.txt")
    (root / "input.txt").symlink_to("redirects/current.txt")
    configure_check_project(root, {
        "input": check_command("-c", "assert open('input.txt').read() == 'before'",
                               paths=["input.txt"], inputs={"files": ["input.txt"]}),
        "docs": check_command("-c", "pass", paths=["redirects/**"]),
    })
    link.unlink()
    link.symlink_to("../after.txt")
    result = cli(root, "--base", "HEAD", "--explain-json")
    plan = json.loads(result.stdout)
    assert result.returncode == 0 and plan["changed"] == ["redirects/current.txt"]
    assert [(entry["check"], entry["reason"]) for entry in plan["checks"]] == [
        ("input", "unproven-input"), ("docs", "affected"),
    ]
    assert cli(root, "--base", "HEAD").returncode == 1


def test_a_check_creating_a_new_input_invalidates_the_executed_plan(check_project, tmp_path):
    root = check_project
    configure_check_project(root, {
        "first": check_command("-c", "open('new.py','w').close()"),
        "second": check_command("-c", "raise SystemExit(4)", paths=["*.py"]),
    })
    report = tmp_path / "report.json"
    result = cli(root, "--base", "HEAD", "--report", report)
    data = read_report(report)
    assert result.returncode == 1 and data["status"] == "invalidated"
    assert data["key"] is None and [entry["check"] for entry in data["checks"]] == ["first"]


@pytest.mark.parametrize("normalize_in_git", [False, True])
def test_rewrite_of_an_already_changed_path_invalidates_report(check_project, tmp_path, normalize_in_git):
    root = check_project
    expected = b"before\n"
    result_bytes = b"before\r\n" if normalize_in_git else b"after\n"
    if normalize_in_git:
        (root / ".gitattributes").write_text("*.py text eol=lf\n")
    configure_check_project(check_project, {"rewrite": check_command(
        "-c", "from pathlib import Path; f = Path('test_sample.py'); "
              f"assert f.read_bytes() == {expected!r}; f.write_bytes({result_bytes!r})", paths=["*.py"],
    )})
    (root / "test_sample.py").write_bytes(expected)
    diff = ["git", "-C", root, "diff", "--binary", "--", "test_sample.py"]
    before = subprocess.check_output(diff)
    report = tmp_path / "report.json"
    result = cli(root, "--base", "HEAD", "--report", report)
    if normalize_in_git:
        assert subprocess.check_output(diff) == before
    data = read_report(report)
    assert result.returncode == 1 and data["status"] == "invalidated"
    assert data["changed"] == ["test_sample.py"] and data["key"] is None
    assert cli(root, "--base", "HEAD", "--reuse", report).returncode == 1


def test_missing_declared_dependency_does_not_execute_the_command(check_project, tmp_path):
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    (bin_dir / "git").symlink_to(shutil.which("git"))
    configure_check_project(check_project, {"external": check_command(
        "-c", "open('ran', 'w').close()", requires=["opencode"],
    )})
    env = {**os.environ, "PATH": str(bin_dir)}
    for opts in ([], ["--report", tmp_path / "report.json"]):
        result = cli(check_project, *opts, env=env)
        assert result.returncode == 1 and "Недоступны зависимости: opencode" in result.stderr.decode()
        assert not (check_project / "ran").exists()
    data = read_report(tmp_path / "report.json")
    assert data["status"] == data["checks"][0]["outcome"] == "unavailable"


def test_missing_optional_dependency_is_recorded_without_blocking(check_project, tmp_path):
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    (bin_dir / "git").symlink_to(shutil.which("git"))
    configure_check_project(check_project, {
        "required": check_command("-c", "pass"),
        "advice": check_command("-c", "raise SystemExit(4)", severity="warning", requires=["opencode"]),
    })
    report = tmp_path / "report.json"
    result = cli(check_project, "--report", report, env={**os.environ, "PATH": str(bin_dir)})
    data = read_report(report)
    assert result.returncode == 0 and data["status"] == "passed"
    assert [(entry["check"], entry["outcome"]) for entry in data["checks"]] == [
        ("required", "passed"), ("advice", "unavailable"),
    ]


def test_changed_declared_input_invalidates_a_successful_command(check_project, tmp_path):
    configure_check_project(check_project, {"stable": check_command(
        "-c", "from pathlib import Path; Path('local/input').write_text('after')",
        inputs={"files": ["local/input"]},
    )})
    (check_project / "local").mkdir()
    (check_project / "local/input").write_text("before")
    report = tmp_path / "report.json"
    result = cli(check_project, "--report", report)
    data = read_report(report)
    assert result.returncode == 1 and data["status"] == "invalidated"
    assert data["checks"][0]["outcome"] == "invalidated" and data["key"] is None


def test_documents_alone_do_not_confirm_readiness(check_project, tmp_path):
    configure_check_project(check_project, {
        "docs": check_command("-c", "pass", kind="documentation"),
    }, workflow={"merge_to_develop": {"group": "test", "scope": "affected"}})
    report = tmp_path / "report.json"
    result = cli(check_project, "--report", report, event="merge_to_develop")
    data = read_report(report)
    assert result.returncode == 1 and data["status"] == "not_configured"
    assert data["checks"][0]["outcome"] == "passed" and not data["key"]


def test_portable_profile_without_commands_is_not_configured(check_project, tmp_path):
    root = check_project
    defaults = root / ".muagba/defaults/checks"
    shutil.copytree(ROOT / "src/checks/defaults", defaults)
    files = {f"checks/{file.name}": sha256(file.read_bytes()).hexdigest() for file in defaults.iterdir()}
    manifest = {
        "muagbaVersion": json.loads((ROOT / "package.json").read_text())["version"],
        "schemaVersions": dict.fromkeys(files, 1),
        "managedFiles": {f"defaults/{key}": digest for key, digest in files.items()},
    }
    (root / ".muagba/manifest.json").write_text(json.dumps(manifest))
    subprocess.run(["git", "-C", root, "add", "."], check=True)
    subprocess.run(["git", "-C", root, "-c", "user.name=Test", "-c", "user.email=t@example.invalid",
                    "commit", "-qm", "installed"], check=True)
    report = tmp_path / "report.json"
    plan = cli(root, "--explain-json", event="manual")
    assert plan.returncode == 0, plan.stderr
    assert (json.loads(plan.stdout)["status"], load_configuration(root)["checks"]) == ("not_configured", {})
    assert cli(root, "--report", report, event="merge_to_develop").returncode == 1
    assert read_report(report)["status"] == "not_configured"
    result = subprocess.run(
        [sys.executable, "-m", "src.checks.workflow", "--project", root, "--entry", "turn"],
        cwd=ROOT, capture_output=True,
    )
    assert result.returncode == 0 and "Нет настроенных проверок." in result.stdout.decode()
    overrides = root / ".muagba/checks"
    overrides.mkdir()
    (overrides / "checks.yaml").write_text('one: {command: ["true"], timeout: 1, severity: blocking}\n')
    invalid = cli(root, "--explain-json", event="manual")
    assert invalid.returncode == 2 and "пустая группа" in invalid.stderr.decode()


def test_pr_status_uses_merge_candidate_not_branch_head(check_project, tmp_path):
    root = check_project
    configure_check_project(root, {"combined": check_command(
        "-c", "from pathlib import Path; assert not (Path('head.txt').exists() and Path('base.txt').exists())",
        kind="test",
    )}, workflow={"merge_to_develop": {"group": "test", "scope": "affected"}})

    def git(*args):
        return subprocess.check_output(
            ["git", "-c", "user.name=Test", "-c", "user.email=t@example.invalid", *args], cwd=root,
        ).decode().strip()

    initial = git("rev-parse", "HEAD")
    git("switch", "-qc", "candidate-base")
    (root / "base.txt").touch()
    git("add", "base.txt")
    git("commit", "-qm", "base change")
    base = git("rev-parse", "HEAD")
    git("init", "--bare", "-q", str(tmp_path / "remote"))
    git("remote", "add", "origin", str(tmp_path / "remote"))
    git("push", "origin", base + ":refs/heads/develop")
    git("switch", "-qc", "task", initial)
    (root / "head.txt").touch()
    git("add", "head.txt")
    git("commit", "-qm", "task change")
    head = git("rev-parse", "HEAD")
    args = ("--base", base, "--pr-head", head, "--pr-base-branch", "develop")
    report = tmp_path / "report.json"
    assert cli(root, *args, event="merge_to_develop").returncode == 2
    git("switch", "candidate-base")
    git("merge", "--no-ff", "-qm", "candidate", head)
    candidate = git("rev-parse", "HEAD")
    result = cli(root, *args, "--report", report, event="merge_to_develop")
    assert result.returncode == 1, result.stderr
    data = read_report(report)
    assert (data["base"], data["prHead"], data["head"], data["changed"]) == (base, head, candidate, ["head.txt"])
    assert data["checks"][0]["outcome"] == "failed"
    assert cli(root, "--base", initial, "--pr-head", head, event="merge_to_develop").returncode == 2
    git("switch", "-qc", "advanced-base", base)
    git("commit", "--allow-empty", "-qm", "advance base")
    git("push", "origin", "HEAD:refs/heads/develop")
    git("switch", "candidate-base")
    stale = cli(root, *args, "--report", report, event="merge_to_develop")
    assert stale.returncode == 2 and "База PR develop изменилась" in stale.stderr.decode()
    assert read_report(report)["checks"] == []


def test_published_entry_uses_same_plan_as_explicit_events(check_project):
    events = ("manual", "agent_turn_completed", "task_completed")
    configure_check_project(check_project, {
        "tests": check_command("-c", "print('tests ran')", kind="test"),
    }, workflow={event: {"group": "test", "scope": "all"} for event in events})
    (check_project / ".opencode").mkdir()
    shutil.copy2(ROOT / ".opencode/check.sh", check_project / ".opencode/check.sh")
    (check_project / ".venv").symlink_to(ROOT / ".venv", target_is_directory=True)
    (check_project / "src").symlink_to(ROOT / "src", target_is_directory=True)
    for event, gate, args in zip(events, ("", "SubagentStop", ""), ([], [], ["--ready"]), strict=True):
        environment = {**os.environ, "MUAGBA_GATE_EVENT": gate, "MUAGBA_GATE_BASE": "", "MUAGBA_GATE_CHANGED": ""}
        actual = subprocess.run(
            ["bash", ".opencode/check.sh", *args, "--explain-json"],
            cwd=check_project, env=environment, capture_output=True,
        )
        expected = cli(check_project, "--explain-json", event=event)
        assert actual.returncode == expected.returncode == 0, (actual.stderr, expected.stderr)
        assert json.loads(actual.stdout) == json.loads(expected.stdout)
        run = subprocess.run(["bash", ".opencode/check.sh", *args], cwd=check_project, env=environment,
                             capture_output=True)
        assert run.returncode == 0 and b"tests ran" in run.stdout, run.stderr
    tree = subprocess.check_output(["git", "rev-parse", "HEAD^{tree}"], cwd=check_project, text=True).strip()
    result = subprocess.run(["bash", ".opencode/check.sh", "--explain-json"], cwd=check_project,
                            env={**environment, "MUAGBA_GATE_EVENT": "Stop", "MUAGBA_GATE_BASE": tree},
                            capture_output=True)
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout)["base"] == tree


def test_diagnostics_reads_yaml_and_never_falls_back_on_corruption(check_project):
    from scripts.setup_state import Ctx, pr_check_levels

    legacy = check_project / ".opencode/check.sh"
    legacy.parent.mkdir()
    legacy.write_text("npm run lint\n")
    assert pr_check_levels(Ctx(check_project)).verdict == "ok"
    configure_check_project(check_project, {"custom": check_command(
        "-c", "open('ran', 'w').close()", kind="test",
    )}, workflow={"manual": {"group": "test", "scope": "all"}})
    (check_project / ".venv").symlink_to(ROOT / ".venv", target_is_directory=True)
    verdict = pr_check_levels(Ctx(check_project))
    assert (verdict.verdict, verdict.detail) == ("ok", "план YAML: custom")
    assert not (check_project / "ran").exists()
    (check_project / ".muagba/defaults/checks/groups.yaml").write_text("wrong: []\n")
    verdict = pr_check_levels(Ctx(check_project))
    assert verdict.verdict == "fail" and "план YAML недоступен" in verdict.detail


def test_diagnostics_of_existing_yaml_with_no_manual_event(check_project):
    from scripts.setup_state import Ctx, pr_check_levels

    configure_check_project(check_project, {"old-tests": check_command("-m", "pytest")},
                            workflow={"scheduled": {"group": "test", "scope": "all"}})
    (check_project / ".venv").symlink_to(ROOT / ".venv", target_is_directory=True)
    verdict = pr_check_levels(Ctx(check_project))
    assert (verdict.verdict, verdict.detail) == ("ok", "план YAML: old-tests")


@pytest.mark.parametrize("missing", ["opencode", "tag"])
def test_non_reusable_release_check_reexecutes_even_when_report_key_matches(check_project, tmp_path, missing):
    configure_check_project(check_project, {
        "ordinary": check_command("-c", "pass"),
        "release-package": check_command(
            "-c", "from pathlib import Path; import subprocess, sys; "
            "sys.exit(not (Path('local/opencode').is_file() and "
            "subprocess.run(['git', 'rev-parse', '--verify', 'refs/tags/v0.6.1']).returncode == 0))",
            reuse=False,
        ),
    })
    opencode = check_project / "local/opencode"
    opencode.parent.mkdir()
    opencode.touch()
    tag = ["git", "-C", check_project, "tag"]
    subprocess.run([*tag, "v0.6.1"], check=True)
    report = tmp_path / "checks.json"
    result = cli(check_project, "--report", report)
    assert result.returncode == 0, (result.stdout, result.stderr)
    previous = read_report(report)

    if missing == "opencode":
        opencode.unlink()
    else:
        subprocess.run([*tag, "-d", "v0.6.1"], check=True)
    result = cli(check_project, "--report", report, "--reuse", report)
    current = read_report(report)
    assert current["key"] == previous["key"]
    assert (result.returncode, current["status"]) == (1, "failed")
    ordinary, release = current["checks"]
    assert ordinary["reused"]
    assert not release.get("reused")
    assert release["outcome"] == "failed"


def test_pytest_addopts_invalidates_previous_pass(check_project, tmp_path, monkeypatch):
    monkeypatch.delenv("PYTEST_ADDOPTS", raising=False)
    configure_check_project(check_project, {"pytest": check_command("-m", "pytest", "-q")})
    before = tmp_path / "before.json"
    result = cli(check_project, "--report", before)
    assert result.returncode == 0, (result.stdout, result.stderr)
    monkeypatch.setenv("PYTEST_ADDOPTS", "--no-such-pytest-option-t2602")
    fresh = cli(check_project)
    assert fresh.returncode == 1, (fresh.stdout, fresh.stderr)
    after = tmp_path / "after.json"
    attempt = cli(check_project, "--reuse", before, "--report", after)
    assert (attempt.returncode, read_report(after)["checks"][0]["outcome"]) == (1, "failed")


@pytest.mark.parametrize("variable", ["NODE_OPTIONS", "npm_config_script_shell", "UV_NO_CONFIG"])
def test_tool_environment_changes_invalidate_key(check_project, monkeypatch, variable):
    configure_check_project(check_project, {"test": check_command("-c", "pass")})
    args = argparse.Namespace(event="test", level=None, base=None)
    monkeypatch.delenv(variable, raising=False)
    before = evidence_key(check_project, {"checks": {}}, args, None)
    monkeypatch.setenv(variable, "")
    assert evidence_key(check_project, {"checks": {}}, args, None) != before


def test_declared_environment_input_only_invalidates_its_check_and_stays_private(check_project, tmp_path, monkeypatch):
    monkeypatch.delenv("T2602_TEST_SECRET", raising=False)
    configure_check_project(check_project, {
        "independent": check_command("-c", "pass"),
        "dependent": check_command(
            "-c", "import os, sys; sys.exit(os.environ.get('T2602_TEST_SECRET'))",
            inputs={"env": ["T2602_TEST_SECRET"]},
        ),
    })
    report = tmp_path / "result.json"
    before = cli(check_project, "--report", report)
    assert before.returncode == 0, before.stderr
    secret = "secret-t2602-should-not-be-in-evidence"
    monkeypatch.setenv("T2602_TEST_SECRET", secret)
    after = cli(check_project, "--report", report, "--reuse", report)
    assert after.returncode == 1, after.stderr
    independent, dependent = read_report(report)["checks"]
    assert independent["reused"]
    assert (dependent["outcome"], dependent["code"]) == ("failed", 1)
    assert "вывод скрыт" in dependent["reason"]
    assert secret.encode() not in after.stdout + after.stderr
    assert secret.encode() not in report.read_bytes()


@pytest.mark.parametrize("in_tree", [False, True])
def test_same_report_can_be_reused_then_prep_error_replaces_previous_pass(check_project, tmp_path, in_tree):
    configure_check_project(check_project, {"test": check_command("-c", "print('check ran')")})
    # Даже вне игнорируемого runtime отчёт не должен становиться собственным входом.
    report = (check_project if in_tree else tmp_path) / "checks.json"
    first = cli(check_project, "--base", "HEAD", "--report", report)
    assert first.returncode == 0 and b"check ran" in first.stdout, first.stderr
    second = cli(check_project, "--base", "HEAD", "--report", report, "--reuse", report)
    assert second.returncode == 0 and read_report(report)["checks"][0].get("reused"), second.stderr
    broken = cli(check_project, "--base", "no-such-ref", "--report", report, "--reuse", report)
    assert broken.returncode == 2, broken.stderr
    error = read_report(report)
    assert error["status"] == "error" and error["key"] is None and error["checks"] == []
    assert "no-such-ref" in error["reason"]
    recovered = cli(check_project, "--base", "HEAD", "--report", report, "--reuse", report)
    assert recovered.returncode == 0 and b"check ran" in recovered.stdout, recovered.stderr
    assert read_report(report)["status"] == "passed"


def test_declared_ignored_file_input_invalidates_reuse_without_exposing_pytest_assert(
    check_project, tmp_path, monkeypatch,
):
    monkeypatch.delenv("PYTEST_ADDOPTS", raising=False)
    configure_check_project(check_project, {"file": check_command(
        "-m", "pytest", "-q",
        inputs={"files": ["local/settings"]},
    )})
    (check_project / "test_sample.py").write_text(
        "from pathlib import Path\n"
        "def test_sample():\n"
        "    assert Path('local/settings').read_text() == 'ready'\n",
        encoding="utf-8",
    )
    report = tmp_path / "report.json"
    settings = check_project / "local/settings"
    settings.parent.mkdir()
    settings.write_text("ready", encoding="utf-8")
    first = cli(check_project, "--report", report)
    assert first.returncode == 0, first.stderr
    unchanged = cli(check_project, "--report", report, "--reuse", report)
    assert unchanged.returncode == 0 and read_report(report)["checks"][0]["reused"]
    secret = "private-fixture-fragment"
    settings.write_text(f"{secret}\nsecond line", encoding="utf-8")
    failed = cli(check_project, "--report", report, "--reuse", report)
    assert failed.returncode == 1, failed.stderr
    data = read_report(report)
    [record] = data["checks"]
    assert (data["status"], record["outcome"], record["code"]) == ("failed", "failed", 1)
    assert not record.get("reused")
    assert secret.encode() not in report.read_bytes()
    assert secret.encode() not in failed.stdout + failed.stderr
    assert "вывод скрыт" in record["reason"]
    assert "вывод скрыт" in failed.stdout.decode("utf-8")
    without_report = cli(check_project)
    assert without_report.returncode == 1
    assert secret.encode() not in without_report.stdout + without_report.stderr


def test_previous_green_report_is_not_visible_during_new_execution(check_project, tmp_path):
    report = tmp_path / "report.json"
    configure_check_project(check_project, {"inspect": check_command(
        "-c", f"import json; data = json.load(open({str(report)!r})); "
              "assert data['status'] == 'running' and data['key'] is None and data['checks'] == []",
    )})
    for _ in range(2):
        run = cli(check_project, "--report", report)
        assert run.returncode == 0, (run.stdout, run.stderr)
        assert read_report(report)["status"] == "passed"
    assert set(tmp_path.iterdir()) == {check_project, report}


def test_unavailable_blocking_check_writes_non_success_report(check_project, tmp_path):
    configure_check_project(check_project, {"missing": {
        "command": ["./no-such-executable"], "timeout": 1, "severity": "blocking",
    }})
    report = tmp_path / "report.json"
    run = cli(check_project, "--report", report)
    assert run.returncode == 1, (run.stdout, run.stderr)
    data = read_report(report)
    assert data["status"] == data["checks"][0]["outcome"] == "unavailable"
    assert "no-such-executable" in data["checks"][0]["reason"]


@pytest.mark.parametrize("tracked", [False, True])
def test_non_utf8_git_path_runs_full_affected_group_and_writes_utf8_report(check_project, tmp_path, tracked):
    paths_guard = check_project / "scripts/tests/paths.sh"
    paths_guard.parent.mkdir(parents=True)
    paths_guard.write_text("echo 'path guard ran'\n", encoding="utf-8")
    configure_check_project(check_project, {
        "python": check_command(
            "-c", f"import sys; sys.path.insert(0, {str(ROOT)!r}); "
                  "from src.checks.repository import main; sys.exit(main())",
            paths=["*.py"],
        ),
        "docs": check_command(
            "-c", f"import sys; sys.stdout.buffer.write({'документация'.encode()!r})", paths=["*.md"],
        ),
    })
    with open(os.fsencode(check_project) + b"/bad-\xff.py", "wb") as stream:
        stream.write(b"# test\n")
    if tracked:
        subprocess.run(["git", "-C", check_project, "add", "."], check=True)
    report = tmp_path / "report.json"
    env = {**os.environ, "PYTHONIOENCODING": "ascii", "PYTHONUTF8": "0", "LC_ALL": "C"}
    plan = cli(check_project, "--base", "HEAD", "--plan-json", env=env)
    assert plan.returncode == 0, plan.stderr
    assert [item["check"] for item in json.loads(plan.stdout)] == ["python", "docs"]
    run = cli(check_project, "--base", "HEAD", "--report", report, env=env)
    assert run.returncode == 0, run.stderr
    assert "используется вся группа" in run.stdout.decode("utf-8")
    assert b"path guard ran" in run.stdout
    assert "документация" in run.stdout.decode("utf-8")
    assert read_report(report)["changed"] == ["bad-\udcff.py"]
