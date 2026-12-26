import json
import runpy
from pathlib import Path
from unittest.mock import patch

import pytest

OWNER = runpy.run_path(str(Path(__file__).resolve().parents[2] / "tools/owner_release_070.py"))


@pytest.mark.parametrize("state", ["MERGED", "OPEN"])
@pytest.mark.parametrize("green", [False, True])
def test_release_requires_ci_and_confirmation(state, green):
    sha = "a" * 40
    info = {
        "state": state, "headRefOid": sha, "baseRefName": "main",
        "headRefName": OWNER["BRANCH"], "isCrossRepository": False,
        "mergeStateStatus": "CLEAN", "isDraft": False,
        "statusCheckRollup": [{"name": name, "conclusion": "SUCCESS"}
                              for name in ("bumped", "check")] if green else [],
    }

    def fake(args, **kwargs):
        if args[:3] == ("gh", "pr", "view"):
            return json.dumps(info)
        if args[:2] == ("git", "rev-parse"):
            return sha
        assert args[:2] in {("git", "status"), ("git", "ls-remote"), ("git", "fetch"),
                            ("git", "merge-base")} or args[:3] == ("gh", "pr", "checks")
        return ""

    with patch("subprocess.check_output", side_effect=fake), patch("builtins.input", return_value="нет") as ask:
        with pytest.raises(SystemExit, match="Отмена" if green else "Нет успешных"):
            OWNER["publish"](35, sha)
        assert ask.call_count == int(green)
