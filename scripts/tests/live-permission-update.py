"""Opt-in: python3 scripts/tests/live-permission-update.py

Requires OpenCode 2.6.7, Git tag v0.7.0, npm and installed project dependencies.
OpenCode 2.6.7 exposes /plugins (Ctrl+U) in the TUI and plugin.update in
the API. A literal /plugin update is not a registered session command.
"""

import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.request
from zipfile import ZipFile


ROOT = Path(__file__).resolve().parents[2]
PACKAGE = "muagba-opencode"
COMMAND = "muagba-base/permissions-update"
DESCRIPTION = "Обновление MUAGBA"
OLD, NEW, PATCH = "0.7.0", "0.8.0", "0.8.1"


def require(condition, detail):
    if not condition:
        raise RuntimeError(detail)


def packages(root, env):
    def run(cwd, *args):
        return subprocess.check_output(args, cwd=cwd, env=env, text=True, timeout=60).strip()

    version = run(root, "opencode", "--version")
    require(version == "opencode v2.6.7", version)
    require(run(ROOT, "git", "rev-parse", "v0.7.0^{commit}") ==
            "e85397936d1d91d36fa9ad8b91311e744b099462", "Unexpected v0.7.0")
    baseline = root / "baseline"
    archive = root / "baseline.zip"
    run(ROOT, "git", "archive", "--format=zip", "-o", archive, "v0.7.0")
    with ZipFile(archive) as snapshot:
        snapshot.extractall(baseline)
    # OpenCode supplies its plugin SDK. Bundle the other runtime libraries
    # from the local installation so the registry needs no upstream.
    modules = ROOT / "node_modules"
    deps = ["ajv", "yaml", *json.loads((modules / "ajv/package.json").read_text())["dependencies"]]
    result = {}
    for version, source in [(OLD, baseline), (NEW, ROOT), (PATCH, ROOT)]:
        stage = root / version
        stage.mkdir()
        packed = json.loads(run(source, "npm", "pack", "--ignore-scripts", "--json",
                                "--pack-destination", stage))[0]
        run(stage, "tar", "-xzf", packed["filename"])
        package = stage / "package"
        if version == PATCH:
            with (package / "src/permissions/defaults/layer.yaml").open("a") as out:
                out.write("\n# compatible update\n")
        manifest = package / "package.json"
        metadata = json.loads(manifest.read_text())
        require(metadata["name"] == PACKAGE, metadata)
        metadata["version"] = version
        for key in ("devDependencies", "peerDependencies", "scripts"):
            metadata.pop(key, None)
        metadata["dependencies"] = {}
        metadata["bundleDependencies"] = deps
        for dep in deps:
            shutil.copytree(modules / dep, package / "node_modules" / dep)
            metadata["dependencies"][dep] = json.loads((modules / dep / "package.json").read_text())["version"]
        manifest.write_text(json.dumps(metadata))
        run(stage, "tar", "-czf", "fixture.tgz", "package")
        result[version] = metadata, (stage / "fixture.tgz").read_bytes()
    return result


@contextmanager
def registry(fixtures):
    versions = {}
    archives = {}

    class Registry(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_GET(self):
            if self.path == "/" + PACKAGE:
                body = json.dumps({"name": PACKAGE, "dist-tags": {"latest": max(versions)},
                                   "versions": versions}).encode()
                mime = "application/json"
            elif self.path in archives:
                body = archives[self.path]
                mime = "application/octet-stream"
            else:
                self.send_error(404)
                return
            self.send_response(200)
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    with ThreadingHTTPServer(("127.0.0.1", 0), Registry) as server:
        url = f"http://127.0.0.1:{server.server_port}"

        def offer(version):
            metadata, data = fixtures[version]
            path = f"/{PACKAGE}/-/{PACKAGE}-{version}.tgz"
            archives[path] = data
            digest = base64.b64encode(hashlib.sha512(data).digest()).decode()
            versions[version] = metadata | {"dist": {"tarball": url + path, "integrity": "sha512-" + digest}}

        offer(OLD)
        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        try:
            yield url, offer
        finally:
            server.shutdown()
            thread.join()


def eventually(check, label):
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        result = check()
        if result:
            return result
        time.sleep(0.2)
    raise RuntimeError(f"Timed out: {label}")


@contextmanager
def serve(project, env):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    password = secrets.token_hex()
    auth = base64.b64encode(f"opencode:{password}".encode()).decode()
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def api(path, body=None, *, method=None):
        request = urllib.request.Request(
            f"http://127.0.0.1:{port}/api/{path}",
            headers={"Authorization": f"Basic {auth}", "Content-Type": "application/json"},
            data=None if body is None else json.dumps(body).encode(), method=method)
        try:
            with opener.open(request, timeout=30) as response:
                value = json.loads(response.read() or "null")
                return value.get("data", value) if isinstance(value, dict) else value
        except urllib.error.URLError as error:
            if path == "info" and getattr(error, "code", 503) == 503:
                return None
            if isinstance(error, urllib.error.HTTPError):
                raise RuntimeError(f"{path}: {error.code} {error.read().decode()}") from error
            raise

    process = subprocess.Popen(
        ["opencode", "serve", "--hostname", "127.0.0.1", "--port", str(port),
         "--log-level", "warn", "--print-logs"], cwd=project, env=env | {"OPENCODE_PASSWORD": password})
    try:
        eventually(lambda: api("info"), "OpenCode API")
        # Standalone serve does not publish the desktop service registration.
        # Exercise the same authenticated saved-permission lookup as the client.
        registration = Path(env["XDG_STATE_HOME"]) / "opencode/service.json"
        registration.parent.mkdir(parents=True, exist_ok=True)
        with registration.open("x") as stream:
            registration.chmod(0o600)
            json.dump({"pid": process.pid, "password": password, "url": f"http://127.0.0.1:{port}"}, stream)
        yield api
    finally:
        process.terminate()
        process.wait(timeout=10)


def exercise(project, api, offer, auto):
    session = api("session", {"title": "Local update", "location": {"directory": str(project)},
                              "permissions": [{"action": "shell", "resource": "*", "effect": "ask"}]})
    sid = session["id"]

    def active(version):
        for plugin in api("plugin"):
            source = plugin["source"]
            if source.get("target") != PACKAGE:
                continue
            require(plugin["state"]["status"] != "failed", plugin)
            if plugin.get("id") == "muagba.base" and source.get("version") == version:
                return plugin["state"]["status"] == "active" and not source.get("updating")
        return False

    eventually(lambda: active(OLD), OLD)
    require(all(c["name"] != COMMAND for c in api("command")), "Command already in baseline")
    endpoint = f"session/{sid}/permission"
    request = {"action": "shell", "resources": ["git status"], "save": ["git status"]}
    question = api(endpoint, request)
    require(question["effect"] == "ask", "expected initial ask")
    api(f"{endpoint}/{question['id']}/reply", {"decision": "always"})
    saved = f"permission/saved?projectID={session['projectID']}"
    approved = api(saved)
    require(len(approved) == 1, "missing saved permission")
    offer(NEW)
    # The API accepts configured package targets; the runtime ID
    # "muagba.base" is rejected with InvalidRequestError (HTTP 400).
    api("plugin/update", {"targets": [PACKAGE]})
    eventually(lambda: active(NEW), NEW)
    print(f"PASS plugin.update: muagba.base {OLD} -> {NEW}", flush=True)
    eventually(lambda: any(c["name"] == COMMAND for c in api("command")), COMMAND)
    inbox = f"session/{sid}/inbox"
    previous = {entry["id"] for entry in api(inbox)}
    api(f"session/{sid}/command", {"name": COMMAND, "text": "check"})

    def result():
        for entry in api(inbox):
            if entry["id"] not in previous and entry["type"] == "synthetic" and entry["sessionID"] == sid:
                if entry["payload"].get("description") == DESCRIPTION:
                    return entry["payload"]["text"].strip()
        return None

    report = eventually(result, DESCRIPTION)
    require("Без истории" in report, report)
    print(f"PASS session.command: /{COMMAND} check -> synthetic: {DESCRIPTION}")
    base = project / ".muagba/defaults/permissions/base.yaml"
    config = project / "opencode.jsonc"
    original = config.read_bytes()

    def confirm(action, decision="apply"):
        with ThreadPoolExecutor(1) as pool:
            future = pool.submit(api, f"session/{sid}/command", {"name": COMMAND, "text": action})
            forms = eventually(lambda: api(f"session/{sid}/form") or (future.done() and "finished"), "owner form")
            require(forms != "finished", [x.get("payload", {}).get("text") for x in api(inbox)][-2:])
            require(len(forms) == 1, "expected a single approval")
            api(f"session/{sid}/form/{forms[0]['id']}/reply", {"answer": {"decision": decision}})
            future.result()

    require(not base.exists(), "unexpected write before approval")
    child = api("session", {"title": "Child", "parentID": sid, "location": {"directory": str(project)}})
    api(f"session/{child['id']}/command", {"name": COMMAND, "text": "enable"})
    require(not api(f"session/{child['id']}/form") and not base.exists(), "child approval")
    confirm("enable", "cancel")
    require(not base.exists() and config.read_bytes() == original, "cancel changed defaults")
    confirm("enable" if auto else "")
    require(base.exists() and (base.parent / "day.yaml").exists(), "manual update failed")
    installed = config.read_bytes()
    prior = base.read_bytes()
    offer(PATCH)
    api("plugin/update", {"targets": [PACKAGE]})
    eventually(lambda: active(PATCH), PATCH)
    require(base.read_bytes() == prior, "applied without owner confirmation")
    confirm("")
    eventually(lambda: b"compatible update" in base.read_bytes(), "updated permissions")
    require(api(saved) == approved, "saved permissions changed after update")
    permissions = {str(f.relative_to(project)): f.read_bytes() for f in base.parent.rglob("*.yaml")}
    stamp = base.stat().st_mtime_ns
    api(f"session/{sid}/command", {"name": COMMAND, "text": ""})
    require(base.stat().st_mtime_ns == stamp, "repeated update rewrote defaults")
    confirm("rollback")
    require(base.read_bytes() == prior and config.read_bytes() == installed, "rollback failed")
    require(api(saved) == approved, "lost saved permission")
    result = api(endpoint, request)
    require(result["effect"] == "allow", result)
    print("PASS owner form, repeat, rollback, always; auto =", auto)
    return permissions


def scenario(auto):
    with tempfile.TemporaryDirectory(prefix="muagba-update-") as directory:
        root = Path(directory).resolve()
        home, project = root / "home", root / "project"
        home.mkdir()
        project.mkdir()
        env = {
            "HOME": str(home), "PATH": os.environ["PATH"], "LANG": "C.UTF-8",
            "XDG_DATA_HOME": str(home / "data"), "XDG_CONFIG_HOME": str(home / "config"),
            "XDG_CACHE_HOME": str(home / "cache"), "XDG_STATE_HOME": str(home / "state"),
            "GIT_CONFIG_NOSYSTEM": "1", "GIT_TERMINAL_PROMPT": "0",
            "OPENCODE_DISABLE_MODELS_FETCH": "1", "OPENCODE_DISABLE_AUTOUPDATE": "1",
            "OPENCODE_DISABLE_MODELS_DEV": "1", "npm_config_offline": "true",
        }
        subprocess.run(["git", "init", "-q"], env=env, cwd=project, check=True)
        subprocess.run(["git", "-c", "user.name=fixture", "-c", "user.email=test@example.com",
                        "commit", "--allow-empty", "-qm", "fixture"], env=env, cwd=project, check=True)
        (project / ".opencode").mkdir()
        template = (ROOT / "template/opencode.jsonc").read_text()
        (project / "opencode.jsonc").write_text(template.replace("{", '{"plugins":["muagba-opencode"],', 1))
        with registry(packages(root, env)) as (url, offer):
            del env["npm_config_offline"]
            env.update(npm_config_registry=url, NPM_CONFIG_REGISTRY=url, BUN_CONFIG_REGISTRY=url)
            with serve(project, env) as api:
                return exercise(project, api, offer, auto)


if __name__ == "__main__":
    require(scenario(True) == scenario(False), "manual and automatic updates differ")
    print("PASS identical managed files")
