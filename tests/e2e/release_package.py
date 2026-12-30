"""Release/full smoke test. Run with npm, Git and OpenCode 2.6.7 on PATH.

npm reads the registry for dependencies; all model requests stay on loopback.
"""

import hashlib
import json
import os
from pathlib import Path
import runpy
import sqlite3
import subprocess
import tempfile
import threading
from contextlib import closing, contextmanager
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from time import monotonic
from zipfile import ZipFile


ROOT = Path(__file__).resolve().parents[2]
LIVE = runpy.run_path(str(ROOT / "scripts/tests/live-connection-permissions.py"))
SERVE, WAIT = LIVE["serve"], LIVE["wait"]
PACKAGE = "muagba-opencode"
BASELINE = "v0.6.1"
BASELINE_COMMIT = "5bd338d8b93b09409899458111a0fc4b22d9efb6"
CONFIGURED = "v0.7.0"
CONFIGURED_COMMIT = "e85397936d1d91d36fa9ad8b91311e744b099462"
PREVIOUS = "v0.8.0"
PREVIOUS_COMMIT = "51251a58984ff73001cc6fea52b7ca168a38b08a"
STABLE = "v0.8.1"
STABLE_COMMIT = "402c163bcf9d2dafb0aa363fd766825ef8e5be12"
OPENCODE_VERSION = "2.6.7"
SETUP = "muagba_setup_configuration"
UPDATE = "muagba-base/permissions-update"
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
                    if name in (SETUP, "muagba_cost") and name not in names and "execute" in names:
                        # OpenCode Code Mode exposes plugin tools via execute.
                        name, args = "execute", {"code": f"return await tools.{name}({json.dumps(args)})"}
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
                    if reason:
                        chunk["usage"] = {"prompt_tokens": 10, "completion_tokens": 2, "total_tokens": 12}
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


@contextmanager
def live_project(env, project, phase):
    with tempfile.TemporaryDirectory(prefix="opencode-", dir=project.parent) as directory:
        with SERVE(project, Path(directory) / "service", "day", environment=env) as api:
            sid = api("POST", "session", {"title": phase, "location": {"directory": str(project)}})["id"]
            yield api, sid


def update_form(api, sid, title):
    path = f"session/{sid}/form"
    try:
        form, = WAIT(lambda: api("GET", path), title)
    except AssertionError as error:
        inbox = api("GET", f"session/{sid}/inbox")
        error.add_note(f"Update messages: {json.dumps(inbox, ensure_ascii=False)[:1200]}")
        raise
    require(form["title"] == title and form["metadata"]["muagbaPermissionPlan"],
            f"Unexpected update form: {form}")
    return form


def answer_form(api, sid, form, decision):
    api("POST", f"session/{sid}/form/{form['id']}/reply", {"answer": {"decision": decision}})


def plugin_root_marker(project):
    config_directory = ".opencode" if (project / ".opencode").is_dir() else ".claude"
    return project / config_directory / "muagba-root"


def verify_plugin(runtime_root, plugin, phase):
    require(Path(runtime_root.read_text(encoding="utf-8").strip()).resolve() == plugin,
            f"{phase}: OpenCode did not load the expected npm installation {plugin}")


def session(env, project, plugin, steps, phase, *, dismiss_update=False):
    start = monotonic()
    runtime_root = plugin_root_marker(project)
    with provider(steps) as endpoint:
        model_env = env | {"FIXTURE_ENDPOINT": endpoint}
        # Use the same tracked provider config through the lifecycle; only the
        # plugin source changes at upgrade, and Git restores it on rollback.
        if dismiss_update:
            with live_project(model_env, project, phase) as (api, sid):
                # Settle the update notice before starting the fixture dialogue.
                # A notice inserted during generation can restart the model turn.
                with ThreadPoolExecutor() as pool:
                    pending = pool.submit(api, "POST", f"session/{sid}/command",
                                          {"name": UPDATE, "text": "offer"})
                    form = update_form(api, sid, "Обновить управляемые файлы проекта?")
                    answer_form(api, sid, form, "cancel")
                    pending.result()
                WAIT(lambda: "Обновление не применено." in json.dumps(
                    api("GET", f"session/{sid}/inbox"), ensure_ascii=False), "cancelled update notice")
                api("POST", f"session/{sid}/prompt", {"text": phase})
                api("POST", f"experimental/session/{sid}/wait")
        else:
            run(model_env, project, "opencode", "run", "--standalone", "--auto", phase, timeout=50)
    verify_plugin(runtime_root, plugin, phase)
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


def check_empty_profile(env, project):
    plan = json.loads(run(env, project, "./.opencode/check.sh", "--explain-json", timeout=60))
    require(plan["status"] == "not_configured" and plan["event"] == "manual" and not plan["checks"],
            f"The package did not install a portable empty checks profile: {plan}")


def git(env, project, *args):
    return run(env, project, "git", "-c", "user.name=Release Fixture",
               "-c", "user.email=fixture@example.invalid", *args)


def released_package(env, root, name, tag, expected):
    sha = git(env, ROOT, "rev-parse", "--verify", f"refs/tags/{tag}^{{commit}}")
    require(sha == expected, f"{tag} points to {sha}, expected {expected}")
    print(f"Baseline: {tag} ({sha})", flush=True)
    source = root / f"{name}-source"
    archive = root / f"{name}.zip"
    git(env, ROOT, "archive", "--format=zip", f"--output={archive}", sha)
    with ZipFile(archive) as snapshot:
        snapshot.extractall(source)
    return install_package(env, root, source, name, tag[1:])


def rollback(env, project, baseline, tag):
    git(env, project, "add", "opencode.jsonc", ".muagba")
    git(env, project, "commit", "-qm", "Upgrade to npm release candidate")
    git(env, project, "revert", "--no-edit", "HEAD")
    require(read_json(project / "opencode.jsonc")["plugins"] == [str(baseline)],
            f"Git rollback did not restore {tag} package source")


def recorded_calls(database):
    with closing(sqlite3.connect(f"{database.as_uri()}?mode=ro", uri=True)) as db:
        rows = set(db.execute("SELECT id, at, payload FROM calls"))
    require(any(json.loads(payload)["model"] == "fixture/fixture" for _, _, payload in rows),
            "No fixture calls recorded by the candidate")
    return rows


def migrate_manifest(project, clean_project):
    source = clean_project / ".muagba"
    target = project / ".muagba"
    before = read_json(target / "manifest.json")
    after = read_json(source / "manifest.json")
    for section in ("schemaVersions", "managedFiles"):
        prefix = "checks/" if section == "schemaVersions" else "defaults/checks/"
        shared = {key: value for key, value in after[section].items() if not key.startswith(prefix)}
        require(before[section] == shared, f"Migration needs a review of {section}")
    for path in before["managedFiles"]:
        require((source / path).read_bytes() == (target / path).read_bytes(),
                f"Migration needs a review of the project default {path}")
    write_json(target / "manifest.json", {**before, "muagbaVersion": after["muagbaVersion"]})


def configured_upgrade(env, root, candidate, version, clean_project):
    baseline = released_package(env, root, "configured", CONFIGURED, CONFIGURED_COMMIT)
    project = root / "configured-project"
    git(env, root, "init", "-q", project)
    configure(project, baseline)
    (project / ".opencode").mkdir()
    session(env, project, baseline, [(SETUP, {}, CONFIGURED[1:])], f"Initialize {CONFIGURED}")
    check_configuration(env, project, baseline, CONFIGURED[1:], fresh=True)
    config = project / ".muagba"
    note = project / USER_FILE
    note.write_text(USER_TEXT + "\n", encoding="utf-8")
    with (config / "config.yaml").open("a", encoding="utf-8") as settings:
        settings.write("\n# Preserve this project customization.\n")
    local = config / "local/demo.yaml"
    local.parent.mkdir(exist_ok=True)
    local.write_text("# Private settings\n", encoding="utf-8")
    manifest = config / "manifest.json"
    original_manifest = manifest.read_bytes()
    previous = {p: p.read_bytes() for p in (note, config / "config.yaml", local)}
    checks = [("read", {"path": str(note)}, USER_TEXT)]
    session(env, project, baseline, checks, f"Existing {CONFIGURED} project with journal")
    runtime = config / "runtime"
    journal = runtime / "logs/agents.jsonl"
    usage = runtime / "usage/usage.jsonl"
    database = usage.with_suffix(".sqlite3")
    # v0.7.0 does not necessarily collect usage outside managed runs.
    usage.parent.mkdir(exist_ok=True)
    with usage.open("a", encoding="utf-8") as log:
        log.write(json.dumps({"id": "legacy-release-call", "at": 1, "model": "fixture/fixture",
                              "input": 1, "output": 2}) + "\n")
    history = {p: p.read_bytes() for p in (journal, usage)}
    require(all(history.values()) and not database.exists(), "Expected pre-SQLite project journals")

    def preserved():
        for path, data in previous.items():
            require(path.read_bytes() == data, f"Changed user data: {path}")
        for path, data in history.items():
            require(path.read_bytes().startswith(data), f"Lost journal history: {path}")

    git(env, project, "add", "opencode.jsonc", ".muagba", USER_FILE)
    git(env, project, "commit", "-qm", f"Working project on {CONFIGURED}")
    configure(project, candidate)
    migrate_manifest(project, clean_project)
    migrated_manifest = manifest.read_bytes()
    expected = json.dumps(read_json(manifest), separators=(",", ":"))
    report = ("muagba_cost", {"format": "detail", "until": 2}, "legacy-release-call")
    session(env, project, candidate, [(SETUP, {}, expected), *checks, report],
            f"Upgrade from {CONFIGURED} to npm {version}", dismiss_update=True)
    preserved()
    require(manifest.read_bytes() == migrated_manifest, "Upgrade rewrote the reviewed manifest")
    check_configuration(env, project, candidate, version)
    calls = recorded_calls(database)
    git(env, project, "check-ignore", str(database))
    require(len(journal.read_bytes()) > len(history[journal]), "Upgrade did not append journal entries")
    history = {p: p.read_bytes() for p in history}
    rollback(env, project, baseline, CONFIGURED)
    session(env, project, baseline, checks, f"Rollback: restored {CONFIGURED} project")
    preserved()
    require(manifest.read_bytes() == original_manifest, "Rollback did not restore the manifest")
    check_configuration(env, project, baseline, CONFIGURED[1:], fresh=True)
    require(len(journal.read_bytes()) > len(history[journal]), "Rollback did not resume journaling")
    require(recorded_calls(database) == calls, "Rollback changed candidate SQLite calls")


def previous_release_upgrade(env, root, candidate, version):
    baseline = released_package(env, root, "previous", PREVIOUS, PREVIOUS_COMMIT)
    project = root / "previous-project"
    git(env, root, "init", "-q", project)
    configure(project, baseline)
    (project / ".opencode").mkdir()
    session(env, project, baseline, [(SETUP, {}, PREVIOUS[1:])], f"Initialize {PREVIOUS}")
    check_configuration(env, project, baseline, PREVIOUS[1:], fresh=True)
    config = project / ".muagba"
    manifest = config / "manifest.json"
    with (config / "config.yaml").open("a", encoding="utf-8") as settings:
        settings.write("\n# Preserve this project customization.\n")
    local = config / "local/demo.yaml"
    local.parent.mkdir(exist_ok=True)
    local.write_text("# Private settings\n", encoding="utf-8")
    preserved = {path: path.read_bytes() for path in (config / "config.yaml", local)}
    before_manifest = manifest.read_bytes()
    launcher = project / ".opencode/check.sh"
    resolver = project / ".opencode/plugin-root"
    before_resolver = resolver.read_bytes()
    require(not launcher.exists(), f"{PREVIOUS} already has the planner launcher")

    def profile_update(*args):
        return json.loads(run(env, candidate, candidate / ".venv/bin/python", "-B", "-m",
                              "src.checks.update", "--project", project, *args))

    configure(project, candidate)
    before_config = (project / "opencode.jsonc").read_bytes()
    runtime_root = plugin_root_marker(project)
    with live_project(env, project, f"Upgrade from {PREVIOUS}") as (api, sid), ThreadPoolExecutor() as pool:
        command = f"session/{sid}/command"
        request = pool.submit(api, "POST", command, {"name": UPDATE, "text": ""})
        form = update_form(api, sid, "Обновить управляемые файлы проекта?")
        verify_plugin(runtime_root, candidate, "Upgrade candidate")
        plan = form["metadata"]["muagbaPermissionPlan"]
        require(any(line.startswith("[БЛОК]") and ".opencode/check.sh ·" in line
                    and "резолвер" in line for line in plan.splitlines()),
                "The update did not explain why the old resolver prevented automatic planner installation")
        require(manifest.read_bytes() == before_manifest and not launcher.exists(),
                "Package swap wrote the planned configuration before consent")
        answer_form(api, sid, form, "apply")
        request.result()
        check_configuration(env, project, candidate, version)
        require(not launcher.exists(), "The blocked launcher was installed by the common update")
        require(local.read_bytes() == preserved[local], "Upgrade changed local settings")
        require(b"# Preserve this project customization.\n" in (config / "config.yaml").read_bytes(),
                "Upgrade removed the project comment")

        updated_manifest = manifest.read_bytes()
        run(env, candidate, "uv", "sync", "--locked", "--no-dev", timeout=60)
        preview = profile_update("preview")
        require(preview["operation"] == "transition" and not launcher.exists(),
                "Checks preview did not preserve the current project")
        result = profile_update("apply", "--confirm", preview["approval"])
        require(result["status"] == "applied", f"Checks transition did not apply: {result}")
        check_empty_profile(env, project)
        print(f"PASS update from {PREVIOUS} and approved checks transition to npm {version}", flush=True)

        preview = profile_update("preview-rollback")
        result = profile_update("rollback", "--confirm", preview["approval"])
        require(result["status"] == "rolled_back" and not launcher.exists()
                and manifest.read_bytes() == updated_manifest,
                "Checks rollback did not restore the common update state")

        request = pool.submit(api, "POST", command, {"name": UPDATE, "text": "rollback"})
        form = update_form(api, sid, "Откатить обновление MUAGBA?")
        answer_form(api, sid, form, "apply")
        request.result()
    require(manifest.read_bytes() == before_manifest and not launcher.exists(),
            "Rollback did not restore the manifest and launcher state")
    require(resolver.read_bytes() == before_resolver, "Rollback did not restore the previous resolver")
    require((project / "opencode.jsonc").read_bytes() == before_config,
            "Rollback did not restore the previous OpenCode configuration")
    for path, contents in preserved.items():
        require(path.read_bytes() == contents, f"Rollback did not restore {path}")
    configure(project, baseline)
    session(env, project, baseline, [("read", {"path": str(manifest)}, PREVIOUS[1:])],
            f"Return to {PREVIOUS}")
    check_configuration(env, project, baseline, PREVIOUS[1:], fresh=True)
    print(f"PASS rollback to {PREVIOUS}", flush=True)


def stable_upgrade(env, root, candidate, version):
    baseline = released_package(env, root, "stable", STABLE, STABLE_COMMIT)
    project = root / "stable-project"
    git(env, root, "init", "-q", project)
    configure(project, baseline)
    (project / ".opencode").mkdir()
    session(env, project, baseline, [(SETUP, {}, STABLE[1:])], f"Initialize {STABLE}", dismiss_update=True)
    check_configuration(env, project, baseline, STABLE[1:], fresh=True)
    config = project / ".muagba"
    local = config / "local/demo.yaml"
    local.parent.mkdir(exist_ok=True)
    local.write_text("# local setting\n", encoding="utf-8")
    manifest = config / "manifest.json"
    original = manifest.read_bytes()
    # Linked sessions read the main checkout's orchestration settings.
    # Switch their plugin before approving the new common manifest.
    linked = root / "stable-linked"
    git(env, project, "add", "opencode.jsonc", ".muagba")
    git(env, project, "commit", "-qm", "Stable configuration")
    git(env, project, "worktree", "add", "--detach", linked, "HEAD")
    (linked / ".opencode").mkdir(exist_ok=True)
    configure(linked, candidate)
    linked_read = [("read", {"path": str(linked / ".muagba/manifest.json")}, STABLE[1:])]
    session(env, linked, candidate, linked_read, "Linked candidate before common update")
    configure(project, candidate)
    with live_project(env, project, f"Update {STABLE}") as (api, sid), ThreadPoolExecutor() as pool:
        for action, title in [("", "Обновить управляемые файлы проекта?"),
                              ("rollback", "Откатить обновление MUAGBA?")]:
            request = pool.submit(api, "POST", f"session/{sid}/command", {"name": UPDATE, "text": action})
            form = update_form(api, sid, title)
            verify_plugin(plugin_root_marker(project), candidate, "Stable upgrade")
            if not action:
                require(manifest.read_bytes() == original, "Manifest changed before approval")
            answer_form(api, sid, form, "apply")
            request.result()
            require(local.read_text(encoding="utf-8") == "# local setting\n", "Local settings changed")
            if not action:
                check_configuration(env, project, candidate, version)
                check_empty_profile(env, project)
                session(env, linked, candidate, linked_read, "Linked candidate after common update")
    require(manifest.read_bytes() == original, "Stable manifest not restored")
    configure(linked, baseline)
    session(env, linked, baseline, linked_read, "Linked stable after rollback")
    configure(project, baseline)
    session(env, project, baseline, [("read", {"path": str(manifest)}, STABLE[1:])],
            f"Return to {STABLE}", dismiss_update=True)
    check_configuration(env, project, baseline, STABLE[1:], fresh=True)
    print(f"PASS upgrade and rollback from {STABLE}", flush=True)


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
            "OPENCODE_DISABLE_MODELS_DEV": "1",
            "FIXTURE_MODEL_KEY": "not-a-secret",
        }
        version = run(env, root, "opencode", "--version")
        require(version == f"opencode v{OPENCODE_VERSION}", f"Expected OpenCode {OPENCODE_VERSION}, got {version!r}")
        print(f"Runtime: {version}", flush=True)

        version = read_json(ROOT / "package.json")["version"]
        candidate = install_package(env, root, ROOT, "candidate", version)
        clean = root / "clean-project"
        git(env, root, "init", "-q", clean)
        configure(clean, candidate)
        setup = (SETUP, {}, version)
        require(not (clean / ".muagba").exists(), "Install fixture is not clean")
        session(env, clean, candidate, [setup], "Clean project: initialize from npm candidate",
                dismiss_update=True)
        check_configuration(env, clean, candidate, version, fresh=True)
        check_empty_profile(env, clean)

        baseline = released_package(env, root, "baseline", BASELINE, BASELINE_COMMIT)

        project = root / "existing-project"
        git(env, root, "init", "-q", project)
        configure(project, baseline)
        policy_file = project / POLICY
        policy_file.parent.mkdir()
        legacy_launcher = project / ".opencode/check.sh"
        legacy_launcher.write_text("#!/usr/bin/env bash\nprintf 'legacy checks\\n'\n", encoding="utf-8")
        legacy_launcher.chmod(0o755)
        write_json(policy_file, {"version": 2, "allow": ["read", SETUP], "ask": [], "deny": ["write"]})
        (project / USER_FILE).write_text(USER_TEXT + "\n", encoding="utf-8")
        previous = {name: (project / name).read_bytes() for name in (POLICY, USER_FILE, ".opencode/check.sh")}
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
        git(env, project, "add", "opencode.jsonc", POLICY, USER_FILE, ".opencode/check.sh")
        git(env, project, "commit", "-qm", f"Working project on {BASELINE}")
        configure(project, candidate)
        session(env, project, candidate, checks, "Existing project: swap package without updating configuration",
                dismiss_update=True)
        check_legacy()
        # Equivalent defaults may be registered automatically. They must not
        # activate orchestration, layered permissions or a new checks launcher.
        config = project / ".muagba/config.yaml"
        if config.exists():
            lines = [line.strip() for line in config.read_text(encoding="utf-8").splitlines()]
            require(not [line for line in lines if line and not line.startswith("#") and line != "{}"],
                    "Package swap implicitly activated a new mechanism")
        for path in (".muagba/permissions/base.yaml", ".muagba/checks"):
            require(not (project / path).exists(), f"Package swap implicitly installed {path}")
        session(env, project, candidate, [setup, *checks], "Existing project: explicitly update and retain policy",
                dismiss_update=True)
        check_legacy()
        check_configuration(env, project, candidate, version)

        audit = {p: p.read_bytes() for p in (project / ".opencode/logs/permission-audit").glob("*.jsonl")}
        require(any(audit.values()), "Missing audit log in original project log directory")
        rollback(env, project, baseline, BASELINE)
        restored = project / ".muagba"
        require(not (restored.exists() and any(path.name != "runtime" for path in restored.iterdir())),
                "Git rollback did not restore legacy configuration")
        for path, data in audit.items():
            require(path.read_bytes() == data, "Rollback changed the permission audit")
        session(env, project, baseline, checks, f"Rollback: restored {BASELINE} project and policy")
        check_legacy()
        configured_upgrade(env, root, candidate, version, clean)
        previous_release_upgrade(env, root, candidate, version)
        stable_upgrade(env, root, candidate, version)
    print(f"PASS release package install, upgrade and rollback ({monotonic() - start:.1f}s)", flush=True)


if __name__ == "__main__":
    main()
