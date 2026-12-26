import argparse
import json
from pathlib import Path
import subprocess
import sys

import pytest


ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from src.checks.workflow import (
    changed_files, dependency_key, evidence_key, load_configuration, load_previous, run_checks, select_checks,
)


def test_documentation_pr_does_not_run_code_suites():
    configuration = load_configuration(ROOT)
    assert select_checks(configuration, "merge_to_develop", ["docs/workflow.md"]) == [
        "repository",
        "documentation",
    ]
    assert select_checks(configuration, "merge_to_main", ["docs/workflow.md"]) == configuration["groups"]["full"]


def test_release_package_check_is_blocking_and_not_part_of_develop():
    configuration = load_configuration(ROOT)
    name = "release-package"
    assert name in select_checks(configuration, "merge_to_main", ["docs/workflow.md"])
    assert name in configuration["groups"][configuration["readiness"]["release"]["group"]]
    assert name not in select_checks(configuration, "merge_to_develop", ["unknown/path"])
    assert configuration["checks"][name]["severity"] == "blocking"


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
    assert list(load_previous(report, old_key)) == ["good"]
    (tmp_path / "new.py").write_text("print('new')\n")
    assert not load_previous(report, evidence_key(tmp_path, configuration, args, None))
    report.write_text(json.dumps({"key": old_key, "checks": [passed, {**passed, "outcome": "failed", "code": 1}]}))
    assert not load_previous(report, old_key)
    report.write_text("{")
    assert not load_previous(report, old_key)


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


def test_bad_event_does_not_select_an_empty_success():
    with pytest.raises(KeyError):
        select_checks(load_configuration(ROOT), "unknown", ["docs/workflow.md"])
