"""Opt-in live test: python3 scripts/tests/live-connection-permissions.py."""

import base64
import concurrent.futures
import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import time
import urllib.error
import urllib.request


PROBE = """
import { appendFileSync } from 'node:fs'
export default { id: 'permissions.probe', async setup(ctx) {
  await ctx.command.transform(editor => editor.add({
    name: 'probe-permission',
    description: 'Probe the real permission kernel without a model',
    execute: async ({sessionID, prompt}) => {
      const { action, resource = "*", label } = JSON.parse(prompt.text)
      const log = (effect) => appendFileSync(ctx.location.directory + "/probe.log",
        JSON.stringify({label, effect}) + "\\n")
      try {
        await ctx.permission.assert({sessionID, action, resources: [resource], save: []})
        log("allow")
      } catch {
        log("deny")
      }
    }
  }))
}}
"""
MCP = """
import json, sys
for line in sys.stdin:
    request = json.loads(line)
    if "id" not in request:
        continue
    result = ({
      "initialize": {"protocolVersion": request.get("params", {}).get("protocolVersion", "2024-11-05"),
                     "capabilities": {"tools": {}}, "serverInfo": {"name": "fixture", "version": "1"}},
      "tools/list": {"tools": [{"name": "read", "description": "Fixture", "inputSchema": {"type": "object"}}]}
    }).get(request.get("method"), {})
    print(json.dumps({"jsonrpc": "2.0", "id": request["id"], "result": result}), flush=True)
"""


def wait(check, description):
    for _ in range(100):
        try:
            result = check()
        except ConnectionError:
            result = None
        if result:
            return result
        time.sleep(0.1)
    raise AssertionError(f"timed out: {description}")


def check_permissions(project, request):
    def session(title, rules=None):
        return request("POST", "session", {"title": title, "location": {"directory": str(project)},
                                            "permissions": rules})["id"]

    def call(sid, action, label, resource="*"):
        return request("POST", f"session/{sid}/command",
                       {"name": "probe-permission", "text": json.dumps({"action": action,
                                                                       "resource": resource, "label": label})})

    a = session("Connection defaults")
    b = session("Unrelated session deny", [{"action": "fixture_read", "resource": "*", "effect": "deny"}])
    assert a != b
    expected_servers = {"fixture", "narta", "narta-agent"}
    def connected():
        servers = request("GET", "mcp")
        return {server["name"] for server in servers if server["status"]["status"] == "connected"} == expected_servers
    try:
        wait(connected, "fixture MCP connections")
    except Exception:
        print("MCP inventory:", request("GET", "mcp"))
        raise
    with concurrent.futures.ThreadPoolExecutor() as pool:
        pending = [pool.submit(call, a, "fixture_read", "default"),
                   pool.submit(call, b, "fixture_read", "session deny")]
        for result in pending:
            try:
                result.result()
            except Exception:
                print("unexpected requests:", request("GET", f"session/{a}/permission"),
                      request("GET", f"session/{b}/permission"))
                raise
    call(a, "narta-agent_read", "agent default")
    call(a, "shell", "mandatory deny", "git tag probe")
    with concurrent.futures.ThreadPoolExecutor() as pool:
        owner = pool.submit(call, a, "narta_read", "owner confirmed")
        approvals = wait(lambda: request("GET", f"session/{a}/permission"), "owner ask")
        assert not request("GET", f"session/{b}/permission")
        request("POST", f"session/{a}/permission/{approvals[0]['id']}/reply", {"decision": "once"})
        owner.result()
    result = {entry["label"]: entry["effect"] for entry in
              map(json.loads, (project / "probe.log").read_text().splitlines())}
    assert result == {"default": "allow", "session deny": "deny", "agent default": "allow",
                      "mandatory deny": "deny", "owner confirmed": "allow"}, result
    return result


def main():
    repo = Path(__file__).resolve().parents[2]
    with tempfile.TemporaryDirectory(prefix="muagba-live-permissions-") as directory:
        root = Path(directory)
        project = root / "project"
        project.mkdir()
        subprocess.run(["git", "init", "-q", str(project)], check=True)
        probe, mcp = project / "probe-plugin", project / "mcp-fixture.py"
        probe.mkdir()
        (probe / "package.json").write_text('{"name":"permission-probe","type":"module","exports":"./server.mjs"}')
        (probe / "server.mjs").write_text(PROBE)
        mcp.write_text(MCP)
        config = project / "opencode.jsonc"
        config.write_text(json.dumps({
            "plugins": [str(repo), str(probe)],
            "mcp": {"servers": {name: {"type": "local", "command": ["python3", str(mcp), name]}
                                for name in ("fixture", "narta", "narta-agent")}},
            "permissions": [{"action": "*", "resource": "*", "effect": "allow"}],
        }, indent=2) + "\n")
        subprocess.run(["git", "-C", str(project), "add", "opencode.jsonc"], check=True)
        subprocess.run(["git", "-C", str(project), "-c", "user.name=probe", "-c",
                        "user.email=probe@example.invalid", "commit", "-qm", "permission fixture"], check=True)
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        env = {k: v for k, v in os.environ.items()
               if not k.startswith(("OPENCODE_", "MUAGBA_", "XDG_"))}
        env.update(HOME=str(root), XDG_CONFIG_HOME=str(root / "config"), XDG_DATA_HOME=str(root / "data"),
                   XDG_CACHE_HOME=str(root / "cache"), XDG_STATE_HOME=str(root / "state"),
                   OPENCODE_PASSWORD="local-permission-test-only")
        authentication = base64.b64encode(f"opencode:{env['OPENCODE_PASSWORD']}".encode()).decode()

        def request(method, path, body=None):
            req = urllib.request.Request(f"http://127.0.0.1:{port}/api/{path}", method=method,
                                         headers={"Content-Type": "application/json",
                                                  "Authorization": f"Basic {authentication}"},
                                         data=None if body is None else json.dumps(body).encode())
            try:
                with urllib.request.urlopen(req, timeout=14) as res:
                    data = res.read()
                    value = json.loads(data) if data else None
                    return value.get("data", value) if isinstance(value, dict) else value
            except urllib.error.HTTPError as error:
                if path == "info" and error.code == 503:
                    return None
                raise RuntimeError(f"{method} {path}: {error.code} {error.read().decode()}") from error
            except urllib.error.URLError as error:
                raise ConnectionError from error

        log = root / "server.log"
        with log.open("w") as out:
            process = subprocess.Popen(
                ["opencode", "serve", "--hostname", "127.0.0.1", "--port", str(port),
                 "--log-level", "warn", "--print-logs"], cwd=project, env=env, stdout=out, stderr=out)
        try:
            wait(lambda: request("GET", "info"), "OpenCode API")
            result = check_permissions(project, request)
            assert not subprocess.check_output(
                ["git", "-C", str(project), "status", "--short", "--", "opencode.jsonc"])
            print(f"PASS: two real sessions; {result}; tracked config unchanged")
        except Exception:
            print(log.read_text())
            raise
        finally:
            process.terminate()
            process.wait(timeout=10)


if __name__ == "__main__":
    main()
