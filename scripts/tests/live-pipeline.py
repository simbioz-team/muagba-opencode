"""Exercise the chat command and actual confirmation forms on a private OpenCode service."""

from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import runpy
import shutil
import subprocess
from tempfile import TemporaryDirectory


HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
LIVE = runpy.run_path(str(HERE / "live-connection-permissions.py"))


def main():
    with TemporaryDirectory(prefix="pipeline-live-") as directory:
        root = Path(directory)
        project = root / "project"
        shutil.copytree(
            REPO / ".muagba",
            project / ".muagba",
            ignore=shutil.ignore_patterns("runtime", "local"),
        )
        subprocess.run(["git", "init", "-q", str(project)], check=True)
        (project / ".opencode").mkdir()
        shutil.copy(REPO / ".opencode/check.sh", project / ".opencode/check.sh")
        (project / ".opencode/opencode.json").write_text(
            json.dumps({"plugins": [str(REPO)]})
        )
        workflow = project / ".muagba/checks/workflow.yaml"
        original = "merge_to_main: {group: release, scope: affected}\n"
        workflow.write_text(original)
        with (
            LIVE["serve"](project, root / "service", "day") as api,
            ThreadPoolExecutor() as pool,
        ):
            sid = api("POST", "session", {"location": {"directory": str(project)}})[
                "id"
            ]
            prefix = f"session/{sid}"

            def command(mode):
                return api(
                    "POST",
                    prefix + "/command",
                    {"name": "muagba-pipeline", "text": mode},
                )

            def reply(answer):
                path = prefix + "/form"
                form = LIVE["wait"](lambda: api("GET", path), "pipeline form")[0]
                api("POST", f"{path}/{form['id']}/reply", {"answer": answer})

            for mode, marker in [
                ("", "agent_turn_completed"),
                ("details", "Источники"),
                ("audit", "рекомендации"),
            ]:
                inbox = prefix + "/inbox"
                previous = {i["id"] for i in api("GET", inbox)}
                command(mode)
                assert any(
                    marker in i["payload"].get("text", "")
                    for i in api("GET", inbox)
                    if i["type"] == "synthetic" and i["id"] not in previous
                ), mode
                assert workflow.read_text() == original
            for decision in ("cancel", "apply"):
                result = pool.submit(command, "fix")
                reply({"fix0": "yes"})
                reply({"decision": decision})
                result.result()
                assert ("scope: all" in workflow.read_text()) == (decision == "apply")
            result = pool.submit(command, "fix rollback")
            reply({"decision": "apply"})
            result.result()
            assert workflow.read_text() == original
            print(
                "PASS OpenCode: pipeline / details / audit / cancel / apply / rollback"
            )


if __name__ == "__main__":
    main()
