import argparse
from pathlib import Path
import subprocess
import sys

import pytest


ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from src.checks.workflow import changed_files, evidence_key, load_configuration, load_previous, run_checks, select_checks


def test_documentation_pr_does_not_run_code_suites():
    configuration = load_configuration(ROOT)
    assert select_checks(configuration, "merge_to_develop", ["docs/workflow.md"]) == [
        "repository",
        "documentation",
    ]
    assert select_checks(configuration, "merge_to_main", ["docs/workflow.md"]) == configuration["groups"]["full"]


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
    report.write_text(
        f'{{"key":"{old_key}","checks":[{{"check":"good","outcome":"passed","code":0}},'
        '{"check":"bad","outcome":"failed","code":1},{"check":"inconsistent","outcome":"passed","code":3}]}'
    )
    assert list(load_previous(report, old_key)) == ["good"]
    (tmp_path / "new.py").write_text("print('new')\n")
    assert not load_previous(report, evidence_key(tmp_path, configuration, args, None))
    report.write_text("{")
    assert not load_previous(report, old_key)


def test_blocking_and_informational_checks_keep_their_actual_outcome(tmp_path):
    settings = {"checks": {
        "blocking": {"command": [sys.executable, "-c", "raise SystemExit(4)"], "timeout": 1, "severity": "blocking"},
        "info": {"command": [str(tmp_path / "missing")], "timeout": 1, "severity": "informational"},
    }}
    results = run_checks(tmp_path, settings, ["blocking", "info"])
    assert [(result["outcome"], result["blocking"]) for result in results] == [
        ("failed", True), ("unavailable", False),
    ]


def test_bad_event_does_not_select_an_empty_success():
    with pytest.raises(KeyError):
        select_checks(load_configuration(ROOT), "unknown", ["docs/workflow.md"])
