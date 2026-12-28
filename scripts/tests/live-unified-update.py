"""Exercise the unified-update form on a local, isolated OpenCode service."""

from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import re
import runpy
import subprocess
from tempfile import TemporaryDirectory


HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
LIVE = runpy.run_path(str(HERE / "live-connection-permissions.py"))
SERVE, WAIT = LIVE["serve"], LIVE["wait"]
COMMAND = "muagba-base/permissions-update"
BASE = ".muagba/defaults/permissions/base.yaml"


def scenario(root, decision):
    root.mkdir()
    project = root / "project"
    (project / ".opencode").mkdir(parents=True)
    (project / ".opencode/opencode.json").write_text(json.dumps({"plugins": [str(REPO)]}))
    subprocess.run(["git", "init", "-q", str(project)], check=True)
    document = project / "AGENTS.md"
    document.write_text("# Fixture\n\nProject note.\n")
    frame = project / ".opencode/guards"
    config = project / "opencode.jsonc"
    mode = "night" if decision == "night" else "day"
    with SERVE(project, root / "service", mode) as api, ThreadPoolExecutor() as pool:
        sid = api("POST", "session", {"title": decision, "location": {"directory": str(project)}})["id"]
        path = f"session/{sid}/form"
        assert not api("GET", path)
        config.write_bytes((REPO / "template/opencode.jsonc").read_bytes())

        def command(text):
            return api("POST", f"session/{sid}/command", {"name": COMMAND, "text": text})

        if decision == "night":
            command("offer")
            assert not api("GET", path)
            assert not (project / BASE).exists()
            return

        ticket = pool.submit(command, "offer")
        form = WAIT(lambda: api("GET", path), "form in existing session")[0]
        plan = form["metadata"]["muagbaPermissionPlan"]
        values = {option["value"] for option in form["fields"][0]["options"]}
        assert {"apply", "apply_except", "reject", "reject_except", "cancel"} == values
        assert "Предыдущее решение" in plan and "каркас" in plan.lower()
        assert not (project / BASE).exists() and not frame.exists()
        number = re.search(rf"^\[\+\] (\d+)\. {re.escape(BASE)} · ", plan, re.M)[1]
        answer = {"decision": decision}
        if decision in ("apply_except", "reject_except"):
            answer["numbers"] = f"{number}–{number}"
        if decision == "stale":
            document.write_text("# Fixture\n\nEdited while waiting.\n")
            answer["decision"] = "apply"
        api("POST", f"{path}/{form['id']}/reply", {"answer": answer})
        ticket.result()

        assert (project / BASE).exists() == (decision in ("apply", "reject_except")), decision
        assert frame.exists() == (decision in ("apply", "apply_except")), decision
        if decision == "apply":
            before = frame.stat().st_mtime_ns
            command("offer")
            assert not api("GET", path)
            assert frame.stat().st_mtime_ns == before
            ticket = pool.submit(command, "rollback")
            form = WAIT(lambda: api("GET", path), "rollback confirmation")[0]
            api("POST", f"{path}/{form['id']}/reply", {"answer": {"decision": "apply"}})
            ticket.result()
            assert not frame.exists() and not (project / BASE).exists()
            assert document.read_text() == "# Fixture\n\nProject note.\n"
            command("offer")
            assert not api("GET", path)


def main():
    cases = ("apply", "apply_except", "reject", "reject_except", "cancel", "stale", "night")
    with TemporaryDirectory(prefix="muagba-unified-live-") as directory:
        for case in cases:
            scenario(Path(directory) / case, case)
            print(f"{case}: OK", flush=True)


if __name__ == "__main__":
    main()
