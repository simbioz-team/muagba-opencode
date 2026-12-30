"""Exercise the unified-update form on a local, isolated OpenCode service."""

from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import re
import runpy
import subprocess
from tempfile import TemporaryDirectory
from urllib.parse import urlencode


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
            command("reset")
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
        numbers = re.findall(rf"^\[\+\] (\d+)\. {re.escape(BASE)} · ", plan, re.M)
        assert len(numbers) > 1
        answer = {"decision": decision}
        if decision in ("apply_except", "reject_except"):
            answer["numbers"] = f"{numbers[0]}–{numbers[-1]}"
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
            for choice in ("cancel", "apply"):
                ticket = pool.submit(command, "reset")
                form = WAIT(lambda: api("GET", path), "reset confirmation")[0]
                assert {o["value"] for o in form["fields"][0]["options"]} == {"cancel", "apply"}
                api("POST", f"{path}/{form['id']}/reply", {"answer": {"decision": choice}})
                ticket.result()
                assert (project / BASE).exists() == (choice == "apply")
            command("reset")
            assert not api("GET", path)


def worktrees(root):
    root.mkdir()
    project = root / "main"
    linked = root / "linked"
    (project / ".opencode").mkdir(parents=True)
    (project / ".opencode/opencode.json").write_text(json.dumps({"plugins": [str(REPO)]}))
    (project / "AGENTS.md").write_text("# Main project\n")

    def git(*args):
        subprocess.run(["git", "-C", str(project), *args], check=True, capture_output=True)

    git("init", "-q")
    git("add", ".")
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Fixture")
    git("worktree", "add", "--detach", str(linked))
    with SERVE(project, root / "service", "day") as api, ThreadPoolExecutor() as pool:
        primary = api("POST", "session", {"title": "Main", "location": {"directory": str(project)}})["id"]
        secondary = api("POST", "session", {"title": "Linked", "location": {"directory": str(linked)}})["id"]
        child = api("POST", "session", {"title": "Child", "parentID": primary,
                                        "location": {"directory": str(project)}})["id"]
        (project / "opencode.jsonc").write_bytes((REPO / "template/opencode.jsonc").read_bytes())

        def offer(sid, text="offer"):
            return api("POST", f"session/{sid}/command", {"name": COMMAND, "text": text})

        requests = [pool.submit(offer, primary), pool.submit(offer, secondary), pool.submit(offer, child)]
        path = f"session/{primary}/form"
        form = WAIT(lambda: api("GET", path), "main checkout form")[0]
        assert not api("GET", f"session/{secondary}/form")
        assert not api("GET", f"session/{child}/form")
        api("POST", f"{path}/{form['id']}/reply", {"answer": {"decision": "apply"}})
        for request in requests:
            request.result()
        assert (project / BASE).exists()
        assert not (linked / BASE).exists() and not (linked / ".opencode/guards").exists()
        offer(secondary, "rollback")
        assert not api("GET", f"session/{secondary}/form")
        assert (project / BASE).exists()


def late_connection(root):
    root.mkdir()
    project = root / "project"
    (project / ".opencode").mkdir(parents=True)
    mcp = project / "late.py"
    mcp.write_text(LIVE["MCP"])
    (project / ".opencode/opencode.json").write_text(json.dumps({
        "plugins": [str(REPO)],
        "mcp": {"servers": {"late": {"type": "local", "command": ["python3", str(mcp)]}}},
    }))
    subprocess.run(["git", "init", "-q", str(project)], check=True)
    with SERVE(project, root / "service", "day") as api, ThreadPoolExecutor() as pool:
        location = "?" + urlencode({"directory": str(project)})

        def wait_status(expected):
            WAIT(lambda: any(s["name"] == "late" and s["status"]["status"] == expected
                             for s in api("GET", "mcp" + location)), f"MCP {expected}")

        wait_status("connected")
        api("POST", "experimental/mcp/late/disconnect" + location)
        sid = api("POST", "session", {"title": "Late MCP", "location": {"directory": str(project)}})["id"]
        (project / "opencode.jsonc").write_bytes((REPO / "template/opencode.jsonc").read_bytes())
        path = f"session/{sid}/form"
        profile = ".muagba/defaults/permissions/mcp/late.yaml"

        def offer():
            return api("POST", f"session/{sid}/command", {"name": COMMAND, "text": "offer"})

        ticket = pool.submit(offer)
        stale = WAIT(lambda: api("GET", path), "plan before MCP reconnect")[0]
        api("POST", "experimental/mcp/late/connect" + location)
        wait_status("connected")
        api("POST", f"{path}/{stale['id']}/reply", {"answer": {"decision": "apply"}})
        ticket.result()
        # Wait for the stale decision to finish before requesting the next plan.
        WAIT(lambda: any("Изменились условия обновления" in i["payload"].get("text", "")
                         for i in api("GET", f"session/{sid}/inbox") if i["type"] == "synthetic"),
             "stale confirmation rejected")
        assert not (project / profile).exists() and not (project / BASE).exists()

        ticket = pool.submit(offer)
        fresh = WAIT(lambda: api("GET", path), "updated MCP plan")[0]
        plan = fresh["metadata"]["muagbaPermissionPlan"]
        assert plan != stale["metadata"]["muagbaPermissionPlan"]
        line = next(line for line in plan.splitlines() if profile in line and "Решение MCP по умолчанию" in line)
        number = re.match(r"\[[+~]\] (\d+)\.", line)[1]
        api("POST", f"{path}/{fresh['id']}/reply", {
            "answer": {"decision": "reject_except", "numbers": number},
        })
        ticket.result()
        installed = (project / profile).read_text()
        assert "version: 1" in installed and "identity:" not in installed
        stamp = (project / profile).stat().st_mtime_ns
        for _ in range(2):
            api("POST", "location/reload")
            wait_status("connected")
            for action, expected in (("disconnect", "disabled"), ("connect", "connected")):
                api("POST", f"experimental/mcp/late/{action}" + location)
                wait_status(expected)
                # This fixture intentionally rejected the rest of the supply. Inspect
                # the MCP proposal independently of unrelated configuration conflicts.
                inbox = f"session/{sid}/inbox"
                seen = {i["id"] for i in api("GET", inbox)}
                api("POST", f"session/{sid}/command", {"name": COMMAND, "text": "check"})
                report = WAIT(lambda: next((i["payload"]["text"] for i in api("GET", inbox)
                                           if i["type"] == "synthetic" and i["id"] not in seen), None),
                              "updated permission report")
                assert "Изменений файлов:" in report and profile not in report, report
                assert not api("GET", path)
                assert (project / profile).read_text() == installed
                assert (project / profile).stat().st_mtime_ns == stamp


def main():
    cases = ("apply", "apply_except", "reject", "reject_except", "cancel", "stale", "night")
    with TemporaryDirectory(prefix="muagba-unified-live-") as directory:
        for case in cases:
            scenario(Path(directory) / case, case)
            print(f"{case}: OK", flush=True)
        worktrees(Path(directory) / "worktrees")
        print("worktrees and child session: OK", flush=True)
        late_connection(Path(directory) / "late")
        print("late MCP connection: OK", flush=True)


if __name__ == "__main__":
    main()
