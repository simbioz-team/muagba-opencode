import argparse
from pathlib import Path
import subprocess
import sys

import pytest


ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from src.checks.workflow import evidence_key, load_configuration, load_previous, run_checks, select_checks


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
        f'{{"key":"{old_key}","checks":[{{"check":"good","outcome":"passed"}},'
        '{"check":"bad","outcome":"failed"}]}'
    )
    assert list(load_previous(report, old_key)) == ["good"]
    (tmp_path / "new.py").write_text("print('new')\n")
    assert not load_previous(report, evidence_key(tmp_path, configuration, args, None))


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
