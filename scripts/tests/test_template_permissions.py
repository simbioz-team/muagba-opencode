#!/usr/bin/env python3
"""Базовый список разрешений из реально копируемого каркаса."""

import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SCRIPTS))
from preflight import bash_rules, by_rules  # noqa: E402


class TemplatePermissionsTests(unittest.TestCase):
    def setUp(self):
        template = SCRIPTS.parent / "template"
        with tempfile.TemporaryDirectory() as home, patch.dict(os.environ, {"HOME": home}):
            self.rules = bash_rules(template)

    def test_composed_read_only_commands(self):
        command = (
            "git worktree list; cat .opencode/full-check; "
            "grep -nE 'CI|гейт|полный' docs/workflow.md; "
            "ls .opencode/heavy*; find . -name harness.yml; "
            "cd docs; nl -ba workflow.md | head -n 10"
        )
        self.assertEqual(by_rules(command, self.rules)[0], "allow")

    def test_known_sed_print_only(self):
        self.assertEqual(by_rules("sed -n '1,120p' README.md", self.rules)[0], "allow")
        self.assertEqual(
            by_rules("sed -n '1,120p' README.md -i", self.rules)[0], "ask"
        )

    def test_read_only_steps_do_not_authorize_mutating_step(self):
        for command in (
            "git status; find . -name harness.yml -delete",
            "find ./docs -exec touch marker {} +",
            "find /outside -name harness.yml",
            "sort -o result.txt input.txt",
            "cat README.md > result.txt",
            "cat .env",
            "nl -ba .env.local",
        ):
            with self.subTest(command=command):
                self.assertEqual(by_rules(command, self.rules)[0], "ask")

    def test_project_rule_overrides_default(self):
        rules = [*self.rules, ("nl *", "deny")]
        self.assertEqual(by_rules("git status; nl -ba README.md", rules)[0], "deny")

    def test_unmatched_step_does_not_hide_later_deny(self):
        for command in (
            "unlisted-tool; git reset --hard HEAD",
            "unlisted-tool; find . -delete; git reset --hard HEAD",
        ):
            with self.subTest(command=command):
                self.assertEqual(by_rules(command, self.rules)[0], "deny")


if __name__ == "__main__":
    unittest.main()
