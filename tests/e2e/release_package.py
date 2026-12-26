"""Release/full smoke test. Run with npm, Git and OpenCode 2.6.7 on PATH.

npm reads the registry for dependencies; all model requests stay on loopback.
"""

import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from time import monotonic
from zipfile import ZipFile


ROOT = Path(__file__).resolve().parents[2]
PACKAGE = "muagba-opencode"
BASELINE = "v0.6.1"
BASELINE_COMMIT = "5bd338d8b93b09409899458111a0fc4b22d9efb6"
OPENCODE_VERSION = "2.6.7"
SETUP = "muagba_setup_configuration"
POLICY = ".opencode/permissions.json"
USER_FILE = "user-note.txt"
USER_TEXT = "User-edited note: keep me through the release update."
DENIED_FILE = "denied-by-project.txt"


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def run(env, cwd, *command, timeout=30):
    try:
        result = subprocess.run(
            command, cwd=cwd, env=env, text=True, capture_output=True, timeout=timeout,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        raise RuntimeError(f"{command[0]} in {cwd}: {error}") from error
    require(result.returncode == 0,
            f"{' '.join(map(str, command))} exited {result.returncode}:\n{result.stdout}{result.stderr}")
    return result.stdout.strip()


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def write_json(path, value):
    path.write_text(json.dumps(value, indent=2) + "\n", encoding="utf-8")


def install_package(env, root, source, name, version):
    start = monotonic()
    target = root / name
    target.mkdir()
    archives = json.loads(run(env, source, "npm", "pack", "--json", "--ignore-scripts",
                              "--pack-destination", target, timeout=60))
    require(len(archives) == 1, f"Expected one npm archive for {name}: {archives}")
    archive = target / archives[0]["filename"]
    require(archive.is_file(), f"npm pack did not produce {archive}")
    if name == "baseline":
        # v0.6.1 refers to @opencode/plugin@latest. Keep the fixture on the
        # agreed runtime without modifying the released package.
        write_json(target / "package.json", {
            "private": True, "overrides": {"@opencode/plugin": OPENCODE_VERSION},
        })
    run(env, target, "npm", "install", "--no-audit", "--no-fund", "--ignore-scripts",
        archive, timeout=90)
    plugin = target / "node_modules" / PACKAGE
    pkg = read_json(plugin / "package.json")
    require((pkg["name"], pkg["version"]) == (PACKAGE, version), f"Unexpected npm package: {pkg}")
    for path in ("src/server.ts", "scripts/template_sync.py", "template/opencode.jsonc"):
        require((plugin / path).is_file(), f"Missing installed package file: {plugin / path}")
    with archive.open("rb") as package:
        digest = hashlib.file_digest(package, "sha256").hexdigest()
    print(f"PASS {name} npm pack/install: {archive.name} sha256={digest} ({monotonic() - start:.1f}s)",
          flush=True)
    return plugin


@contextmanager
def provider(steps):
    """Drive exact tool calls, then verify the real tool results sent back by OpenCode."""
    completed = []
    errors = []

    class Fixture(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            try:
                require(self.path == "/v1/chat/completions", f"Unexpected provider path: {self.path}")
                payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                names = {entry["function"]["name"] for entry in payload.get("tools", [])}
                results = [message["content"] for message in payload["messages"] if message["role"] == "tool"]
                index = len(results)
                # Ancillary requests (e.g. session title) do not advertise tools.
                # They may not satisfy any part of the checked dialogue.
                events = [({"role": "assistant", "content": "Fixture complete."}, "stop")]
                if names or results:
                    require(index == len(completed) <= len(steps), f"Unexpected tool results: {results!r}")
                    if results:
                        fragment = steps[index - 1][2]
                        require(fragment in str(results[-1]), f"Expected {fragment!r}, got {results[-1]!r}")
                    completed.append(index)
                if names and index < len(steps):
                    name, args, _ = steps[index]
                    if name == SETUP and name not in names and "execute" in names:
                        # OpenCode Code Mode exposes plugin tools via execute.
                        name, args = "execute", {"code": f"return await tools.{SETUP}({{}})"}
                    require(name in names, f"Tool {name!r} absent; offered tools: {sorted(names)}")
                    call = {"index": 0, "id": f"call_{index}", "type": "function",
                            "function": {"name": name, "arguments": json.dumps(args)}}
                    events = [({"role": "assistant", "tool_calls": [call]}, None), ({}, "tool_calls")]
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                for delta, reason in events:
                    chunk = {"id": "test", "object": "chat.completion.chunk", "created": 1,
                             "model": "fixture",
                             "choices": [{"index": 0, "delta": delta, "finish_reason": reason}]}
                    self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
                self.wfile.write(b"data: [DONE]\n\n")
            except (KeyError, ValueError, RuntimeError) as error:
                errors.append(str(error))
                self.send_error(400, "Invalid release fixture request")

    with ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as server:
        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}/v1"
        except RuntimeError as error:
            if errors:
                error.add_note(f"Fixture provider: {errors}")
            raise
        finally:
            server.shutdown()
            thread.join()
        require(not errors, f"Fixture provider: {errors}")
        require(completed == list(range(len(steps) + 1)), f"Incomplete provider dialogue: {completed}")


def session(env, project, plugin, steps, phase):
    start = monotonic()
    runtime_root = project / (".opencode" if (project / ".opencode").is_dir() else ".claude") / "muagba-root"
    with provider(steps) as endpoint:
        # Use the same tracked provider config through the lifecycle; only the
        # plugin source changes at upgrade, and Git restores it on rollback.
        run(env | {"FIXTURE_ENDPOINT": endpoint}, project,
            "opencode", "run", "--standalone", "--auto", phase, timeout=50)
    require(Path(runtime_root.read_text(encoding="utf-8").strip()).resolve() == plugin,
            f"{phase}: OpenCode did not load the expected npm installation {plugin}")
    print(f"PASS {phase} ({monotonic() - start:.1f}s)", flush=True)


def configure(project, plugin):
    write_json(project / "opencode.jsonc", {
        "plugins": [str(plugin)],
        "model": "fixture/fixture",
        "providers": {"fixture": {
            "name": "Local release fixture",
            "env": ["FIXTURE_MODEL_KEY"],
            "package": "@opencode/ai/providers/openai-compatible",
            "settings": {"baseURL": "{env:FIXTURE_ENDPOINT}"},
            "models": {"fixture": {"name": "Fixture", "capabilities": {"tools": True}}},
        }},
    })


def check_configuration(env, project, plugin, version, *, fresh=False):
    config = project / ".muagba"
    manifest = read_json(config / "manifest.json")
    require(manifest["muagbaVersion"] == version, f"Incorrect installed version in {manifest}")
    require(manifest["schemaVersions"].get("config.yaml") == 1, f"Incorrect config schema: {manifest}")
    require("defaults/config.yaml" in manifest["managedFiles"], f"Missing general defaults: {manifest}")
    for name, digest in manifest["managedFiles"].items():
        relative = Path(name)
        require(relative.parts[:1] == ("defaults",) and ".." not in relative.parts,
                f"Unexpected managed path: {name}")
        path = config / name
        require(hashlib.sha256(path.read_bytes()).hexdigest() == digest, f"Checksum mismatch: {path}")
        scoped = config / path.relative_to(config / "defaults")
        require(scoped.is_file(), f"Missing project configuration: {scoped}")
    if fresh:
        default = config / "defaults/config.yaml"
        require(default.read_bytes() == (plugin / "src/configuration/defaults/config.yaml").read_bytes(),
                "Project defaults do not match the installed candidate")
        require("defaults/config.yaml" in (config / "config.yaml").read_text(encoding="utf-8"),
                "Project config does not link to local defaults")
    run(env, project, "git", "check-ignore", ".muagba/local/demo.yaml")


def git(env, project, *args):
    return run(env, project, "git", "-c", "user.name=Release Fixture",
               "-c", "user.email=fixture@example.invalid", *args)


def main():
    start = monotonic()
    with tempfile.TemporaryDirectory(prefix="muagba-release-") as directory:
        root = Path(directory).resolve()
        home = root / "home"
        home.mkdir()
        # No inherit of existing OpenCode sessions, settings, npm config or credentials.
        env = {
            "PATH": os.environ["PATH"], "HOME": str(home), "LANG": "C.UTF-8",
            "XDG_CACHE_HOME": str(home / ".cache"), "XDG_CONFIG_HOME": str(home / ".config"),
            "XDG_DATA_HOME": str(home / ".local/share"), "XDG_STATE_HOME": str(home / ".local/state"),
            "GIT_CONFIG_NOSYSTEM": "1", "GIT_TERMINAL_PROMPT": "0",
            "OPENCODE_DISABLE_MODELS_FETCH": "1", "OPENCODE_DISABLE_AUTOUPDATE": "1",
            "FIXTURE_MODEL_KEY": "not-a-secret",
        }
        version = run(env, root, "opencode", "--version")
        require(version == f"opencode v{OPENCODE_VERSION}", f"Expected OpenCode {OPENCODE_VERSION}, got {version!r}")
        baseline_sha = git(env, ROOT, "rev-parse", "--verify", f"refs/tags/{BASELINE}^{{commit}}")
        require(baseline_sha == BASELINE_COMMIT, f"{BASELINE} points to {baseline_sha}, expected {BASELINE_COMMIT}")
        print(f"Runtime: {version}; baseline: {BASELINE} ({baseline_sha})", flush=True)

        version = read_json(ROOT / "package.json")["version"]
        candidate = install_package(env, root, ROOT, "candidate", version)
        clean = root / "clean-project"
        git(env, root, "init", "-q", clean)
        configure(clean, candidate)
        setup = (SETUP, {}, version)
        require(not (clean / ".muagba").exists(), "Install fixture is not clean")
        session(env, clean, candidate, [setup], "Clean project: initialize from npm candidate")
        check_configuration(env, clean, candidate, version, fresh=True)

        source = root / "baseline-source"
        archive = root / "baseline.zip"
        git(env, ROOT, "archive", "--format=zip", f"--output={archive}", baseline_sha)
        with ZipFile(archive) as snapshot:
            snapshot.extractall(source)
        baseline = install_package(env, root, source, "baseline", BASELINE[1:])

        project = root / "existing-project"
        git(env, root, "init", "-q", project)
        configure(project, baseline)
        policy_file = project / POLICY
        policy_file.parent.mkdir()
        write_json(policy_file, {"version": 2, "allow": ["read", SETUP], "ask": [], "deny": ["write"]})
        (project / USER_FILE).write_text(USER_TEXT + "\n", encoding="utf-8")
        previous = {name: (project / name).read_bytes() for name in (POLICY, USER_FILE)}
        manifest = project / ".muagba/manifest.json"
        checks = [
            ("read", {"path": str(project / USER_FILE)}, USER_TEXT),
            ("write", {"path": str(project / DENIED_FILE), "content": "must not appear"},
             "запрещено проектным правилом для write"),
        ]

        def check_legacy():
            require(not (project / DENIED_FILE).exists(), "Operation denied by legacy policy created a file")
            for name, contents in previous.items():
                require((project / name).read_bytes() == contents, f"Upgrade changed user file {name}")

        session(env, project, baseline, checks, f"Existing project: baseline {BASELINE} policy")
        check_legacy()
        require(not manifest.exists(), "Legacy fixture has a manifest before explicit update")
        git(env, project, "add", "opencode.jsonc", POLICY, USER_FILE)
        git(env, project, "commit", "-qm", f"Working project on {BASELINE}")
        configure(project, candidate)
        session(env, project, candidate, checks, "Existing project: swap package without updating configuration")
        check_legacy()
        require(not manifest.exists(), "Swapping packages implicitly updated project configuration")
        session(env, project, candidate, [setup, *checks], "Existing project: explicitly update and retain policy")
        check_legacy()
        check_configuration(env, project, candidate, version)

        git(env, project, "add", "opencode.jsonc", ".muagba")
        git(env, project, "commit", "-qm", "Upgrade to npm release candidate")
        git(env, project, "revert", "--no-edit", "HEAD")
        require(read_json(project / "opencode.jsonc")["plugins"] == [str(baseline)],
                f"Git rollback did not restore {BASELINE} package source")
        require(not (project / ".muagba").exists(), "Git rollback did not restore legacy configuration")
        session(env, project, baseline, checks, f"Rollback: restored {BASELINE} project and policy")
        check_legacy()
    print(f"PASS release package install, upgrade and rollback ({monotonic() - start:.1f}s)", flush=True)


if __name__ == "__main__":
    main()
