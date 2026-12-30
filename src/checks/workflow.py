"""Исполнение проектного набора проверок по событию и затронутым путям."""

import argparse
from contextlib import ExitStack, nullcontext
from datetime import datetime, timezone
from hashlib import file_digest, sha256
from io import TextIOWrapper
import json
import os
from pathlib import Path
import platform
import re
import shutil
import stat
import subprocess
import sys
from tempfile import NamedTemporaryFile, TemporaryFile
import time

from src.configuration.manifest import read_general_configuration, read_project_configuration, read_project_manifest
from src.checks.plan import CODE_KINDS, PR_EVENTS, comparison_revision, decisions, git, NON_UTF8, pr_candidate
from src.checks.plan import select_checks as select_checks
from src.checks.update_lock import checks_reader


ROOT = Path(__file__).resolve().parents[2]
SCHEMA = Path(__file__).with_name("schema.json")
PROFILE_FILES = json.loads(Path(__file__).with_name("profile-files.json").read_text(encoding="utf-8"))
DEPENDENCY_PATHS = {"node": "node_modules", "python": ".venv"}
ENVIRONMENT_NAMES = {
    "BASH_ENV", "CI", "ENV", "HOME", "LANG", "LANGUAGE", "PATH", "SHELL", "TZ", "VIRTUAL_ENV",
    "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR",
}
ENVIRONMENT_PREFIXES = ("GIT_", "LC_", "NODE_", "NPM_", "PIP_", "PYTEST_", "PYTHON", "UV_", "XDG_")
PRIVATE_OUTPUT_REASON = "вывод скрыт: проверка использует объявленные приватные входы"


def configuration_layers(root, *, read_file=None, preview=False):
    schema = json.loads(SCHEMA.read_text(encoding="utf-8"))
    installed = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]
    manifest = read_project_manifest(root, read_file=read_file)
    if not manifest:
        raise ValueError(".muagba/manifest.json: проектная конфигурация не настроена")
    general = read_general_configuration(root, installed, manifest=manifest, read_file=read_file)
    if not preview and general.get("mechanisms", {}).get("checks") == "legacy":
        raise ValueError(".muagba/config.yaml: YAML-планировщик отключён (mechanisms.checks: legacy)")
    result = {}
    sources = {}
    for name, definition in PROFILE_FILES.items():
        filename = f"checks/{name}.yaml"
        resolved = read_project_configuration(
            root, filename, installed, [definition["schemaVersion"]], schema["$defs"][name],
            manifest=manifest, read_file=read_file,
        )
        result[name] = resolved["value"]
        sources[name] = resolved["sources"]
    checks = result["checks"]
    groups = result["groups"]
    for name, members in groups.items():
        if checks and not members:
            raise ValueError(f"groups.yaml: {name}: пустая группа при настроенных проверках")
        unknown = set(members) - checks.keys()
        if unknown:
            raise ValueError(f"groups.yaml: {name}: неизвестные проверки: {', '.join(sorted(unknown))}")
    for section in ("workflow", "readiness"):
        for name, rule in result[section].items():
            if rule["group"] not in groups:
                raise ValueError(f"{section}.yaml: {name}: неизвестная группа {rule['group']}")
    return result, sources


def load_configuration(root):
    return configuration_layers(root)[0]


def changed_files(root, base, artifacts=(), *, candidate=None):
    if not base:
        return None
    diff = ["diff", "--name-only", "--no-renames", "--no-ext-diff", "--no-textconv", "-z"]
    if candidate:
        data = git(root, *diff, base, candidate, "--").split(b"\0")
    else:
        data = git(root, *diff, base, "HEAD", "--").split(b"\0")
        data += git(root, *diff, base, "--").split(b"\0")
        data += git(root, *diff, "--cached", base, "--").split(b"\0")
        data += list(untracked_paths(root, artifacts))
    paths = set(filter(None, data))
    return sorted(name.decode("utf-8", errors="surrogateescape") for name in paths)


def untracked_paths(root, artifacts=()):
    paths = subprocess.check_output(
        ["git", "ls-files", "-z", "--others", "--exclude-standard"], cwd=root,
    )
    excluded = {path.parent.resolve() / path.name for path in artifacts if path is not None}
    return [name for name in filter(None, paths.split(b"\0")) if root / os.fsdecode(name) not in excluded]


def dependency_available(root, name):
    if name == "python":
        python = root / ".venv/bin/python"
        return python.is_file() and os.access(python, os.X_OK)
    if name == "node":
        return shutil.which("node") is not None and (root / "node_modules").is_dir()
    return shutil.which(name) is not None


def run_checks(root, configuration, selected, reused=None, dependency_keys=None, inputs=None, redact=str):
    reused = reused or {}
    dependency_keys = dependency_keys or {}
    inputs = inputs or {}
    records = []
    for name in selected:
        check = configuration["checks"][name]
        dependencies = {key: dependency_keys.get(key) for key in check.get("requires", [])}
        missing = [key for key in dependencies if not dependency_available(root, key)]
        input_key = inputs.get(name)
        if (not missing and check.get("reuse", True) and name in reused
                and all(dependencies.values()) and reused[name]["dependencies"] == dependencies
                and (name not in inputs or input_key is not None) and reused[name].get("inputs_key") == input_key
                and reused[name]["blocking"] == (check["severity"] == "blocking")):
            print(f"==> {name} (из предыдущего отчёта)", flush=True)
            records.append({**reused[name], "reused": True})
            continue
        started_at = datetime.now(timezone.utc).isoformat()
        start = time.monotonic()
        declared = check.get("inputs", {})
        private = bool(declared.get("env") or declared.get("files"))
        suffix = f" ({PRIVATE_OUTPUT_REASON})" if private else ""
        print(f"==> {name}{suffix}", flush=True)
        # Не сохраняем даже часть вывода приватной проверки: инструменты могут
        # переформатировать значения входов так, что поиск по строке не поможет.
        with (nullcontext(None) if private else TemporaryFile()) as output:
            reason = None
            try:
                if missing:
                    raise FileNotFoundError("Недоступны зависимости: " + ", ".join(missing))
                status = subprocess.run(
                    check["command"], cwd=root, timeout=check["timeout"], check=False,
                    stdout=subprocess.DEVNULL if output is None else output, stderr=subprocess.STDOUT,
                ).returncode
                outcome = "passed" if status == 0 else "failed"
                if status:
                    reason = f"команда завершилась с кодом {status}"
            except (OSError, subprocess.TimeoutExpired) as exc:
                status = None
                outcome = "unavailable"
                if missing:
                    reason = str(exc)
                    if not private:
                        print(reason, file=sys.stderr)
                elif not private:
                    print(exc, file=sys.stderr)
                    reason = str(exc)
                elif isinstance(exc, subprocess.TimeoutExpired):
                    reason = f"превышен таймаут ({check['timeout']} с)"
                else:
                    reason = f"не удалось запустить команду (errno: {exc.errno})"
            if output is not None:
                if reason:
                    output.seek(max(0, output.tell() - 4096))
                    tail = output.read().decode("utf-8", errors="replace").strip()
                    if tail:
                        reason = f"{reason}\n{tail}"
                    reason = redact(reason)
                output.seek(0)
                shutil.copyfileobj(TextIOWrapper(output, encoding="utf-8", errors="replace"), sys.stdout)
                sys.stdout.flush()
            elif reason:
                print(reason, file=sys.stderr, flush=True)
                reason = f"{reason}; {PRIVATE_OUTPUT_REASON}"
        records.append({
            "check": name,
            "outcome": outcome,
            "code": status,
            "blocking": check["severity"] == "blocking",
            "severity": check["severity"],
            "dependencies": dependencies,
            "started_at": started_at,
            "reason": reason,
            "duration_ms": round((time.monotonic() - start) * 1000),
            **({"inputs_key": input_key} if name in inputs else {}),
        })
    return records


def raise_walk_error(error):
    raise error


def dependency_key(directory):
    if not directory.is_dir() or directory.is_symlink():
        return None
    digest = sha256()
    interpreter = Path(sys.executable).resolve()
    try:
        for root, dirs, files in os.walk(directory, onerror=raise_walk_error):
            dirs[:] = sorted(name for name in dirs if name != "__pycache__")
            for name in sorted(dirs + files):
                path = Path(root) / name
                digest.update(os.fsencode(path.relative_to(directory)) + b"\0")
                digest.update(str(path.lstat().st_mode).encode() + b"\0")
                if path.is_symlink():
                    target = path.resolve(strict=True)
                    if not target.is_relative_to(directory) and target != interpreter:
                        return None
                    digest.update(os.fsencode(path.readlink()) + b"\0")
                    if target == interpreter:
                        digest.update(str(target.stat().st_mode).encode() + b"\0")
                        with target.open("rb") as stream:
                            digest.update(file_digest(stream, "sha256").digest())
                elif path.is_file():
                    with path.open("rb") as stream:
                        digest.update(file_digest(stream, "sha256").digest())
    except (OSError, RuntimeError):
        return None
    return digest.hexdigest()


def dependency_fingerprint(root, name):
    if name != "opencode":
        return dependency_key(root / DEPENDENCY_PATHS[name])
    binary = shutil.which("opencode")
    if not binary:
        return None
    try:
        with Path(binary).open("rb") as stream:
            return file_digest(stream, "sha256").hexdigest()
    except OSError:
        return None


def shared_environment():
    return {
        name: value for name, value in os.environ.items()
        if name.upper() in ENVIRONMENT_NAMES or name.upper().startswith(ENVIRONMENT_PREFIXES)
    }


def redact_environment(text, values):
    # Не записываем в артефакт даже те значения, которые напечатала сама команда.
    literals = sorted(set(filter(None, values)), key=len, reverse=True)
    if not literals:
        return text
    pattern = "|".join(re.escape(value) for value in literals)
    return re.sub(pattern, "[redacted]", text)


def check_inputs_key(root, inputs):
    files = {}
    for name in inputs.get("files", []):
        path = root / name
        try:
            mode = path.stat().st_mode
            if not stat.S_ISREG(mode):
                return None
            target = str(path.resolve(strict=True))
            with path.open("rb") as stream:
                files[name] = [target, mode, file_digest(stream, "sha256").hexdigest()]
        except FileNotFoundError:
            files[name] = None
        except (OSError, RuntimeError, ValueError):
            return None
    env = {name: os.environ.get(name) for name in inputs.get("env", [])}
    return sha256(json.dumps({"env": env, "files": files}, sort_keys=True).encode()).hexdigest()


def snapshot_key(root, head, artifacts):
    staged = git(root, "diff", "--binary", "--no-ext-diff", "--no-textconv", "--cached", "HEAD", "--")
    digest = sha256(head)
    digest.update(sha256(staged).digest())
    tracked = git(root, "ls-files", "-z", "--cached").split(b"\0")
    names = (set(tracked) | set(untracked_paths(root, artifacts))) - {b""}
    for name in sorted(names):
        file = root / os.fsdecode(name)
        digest.update(name + b"\0")
        try:
            info = file.lstat()
        except FileNotFoundError:
            digest.update(b"missing\0")
            continue
        if stat.S_ISLNK(info.st_mode):
            content = sha256(os.fsencode(file.readlink())).digest()
        elif stat.S_ISREG(info.st_mode):
            # Git filters and core.autocrlf can hide changes to bytes a check reads.
            fd = os.open(file, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
            with os.fdopen(fd, "rb") as stream:
                opened = os.fstat(fd)
                if not stat.S_ISREG(opened.st_mode) or fingerprint(opened) != fingerprint(info):
                    raise ValueError(f"{file}: вход изменился при чтении")
                content = file_digest(stream, "sha256").digest()
        elif stat.S_ISDIR(info.st_mode):
            if next(file.iterdir(), None) is None:
                content = sha256(b"empty-directory").digest()
            else:
                nested_root = Path(os.fsdecode(git(file, "rev-parse", "--show-toplevel")).rstrip("\n"))
                if nested_root.resolve() != file.resolve():
                    raise ValueError(f"{file}: не удалось подтвердить содержимое каталога")
                content = snapshot_key(file, git(file, "rev-parse", "HEAD"), ())
        else:
            raise ValueError(f"{file}: не удалось подтвердить содержимое пути")
        if fingerprint(file.lstat()) != fingerprint(info):
            raise ValueError(f"{file}: вход изменился при чтении")
        digest.update(str(info.st_mode).encode() + b"\0" + content)
    return digest.digest()


def fingerprint(info):
    return info.st_dev, info.st_ino, info.st_mode, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def evidence_key(root, configuration, args, changed, *, head=None, artifacts=(), snapshot=None):
    if snapshot is None:
        snapshot = snapshot_key(root, head if head is not None else git(root, "rev-parse", "HEAD"), artifacts)
    digest = sha256(snapshot)
    if args.base:
        digest.update(git(root, "rev-parse", args.base))
    tools = {}
    for name in ("git", "bash", "node", "npm", "uv"):
        path = shutil.which(name)
        if path:
            version = subprocess.run([path, "--version"], capture_output=True, timeout=5, check=False)
            tools[name] = [path, version.stdout.partition(b"\n")[0].hex(), version.returncode]
    digest.update(json.dumps({
        "configuration": configuration,
        "event": args.event,
        "level": args.level,
        "base": args.base,
        "changed": changed,
        "platform": platform.platform(),
        "python": sys.version,
        "root": str(root),
        "environment": shared_environment(),
        "tools": tools,
    }, sort_keys=True).encode())
    return digest.hexdigest()


def valid_success(item):
    severity = item.get("severity")
    if severity not in ("blocking", "warning", "informational") or item.get("blocking") is not (severity == "blocking"):
        return False
    try:
        started = datetime.fromisoformat(item.get("started_at", ""))
    except (TypeError, ValueError):
        return False
    return (
        started.tzinfo is not None
        and item.get("outcome") == "passed" and type(item.get("code")) is int and item["code"] == 0
        and "reason" in item and item["reason"] is None and isinstance(item.get("dependencies"), dict)
        and type(item.get("duration_ms")) is int and item["duration_ms"] >= 0
    )


def load_previous(path):
    if not path or not path.is_file():
        return {}
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def matching_successes(report, key):
    if (key is None or not isinstance(report, dict) or report.get("key") != key
            or report.get("status") in ("error", "running") or not isinstance(report.get("checks"), list)):
        return {}
    records = {}
    seen = set()
    for item in report["checks"]:
        if not isinstance(item, dict) or not isinstance(item.get("check"), str):
            continue
        name = item["check"]
        if name in seen:
            return {}
        seen.add(name)
        if valid_success(item):
            records[name] = item
    return records


def write_report(path, report):
    path.parent.mkdir(parents=True, exist_ok=True)
    # Один том и rename: читатель видит целый старый или целый новый отчёт.
    with NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as stream:
        temporary = Path(stream.name)
        try:
            json.dump(report, stream, indent=2)
            stream.write("\n")
            stream.close()
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)


def paths_for_plan(root, args, artifacts, candidate):
    if not args.changed:
        return changed_files(root, args.base, artifacts, candidate=candidate)
    try:
        return args.changed.read_bytes().decode("utf-8", errors="surrogateescape").splitlines()
    except OSError:
        return None


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--event")
    mode.add_argument("--level", help="Уровень готовности из readiness.yaml")
    mode.add_argument("--entry", choices=("manual", "turn", "ready"), help="Штатная точка входа")
    parser.add_argument("--base")
    parser.add_argument("--pr-head", help="Полный SHA головы PR; проверить, что HEAD соответствует кандидату")
    parser.add_argument("--pr-base-branch", help="Сверить SHA базы PR с текущей веткой на origin")
    parser.add_argument("--project", type=Path, default=Path.cwd())
    parser.add_argument("--changed", type=Path, help="Список затронутых путей, по одному на строку")
    plan = parser.add_mutually_exclusive_group()
    plan.add_argument("--list", action="store_true")
    plan.add_argument("--plan-json", action="store_true")
    plan.add_argument("--explain-json", action="store_true", help="Структурированный план с причинами и источниками")
    parser.add_argument("--report", type=Path)
    parser.add_argument("--reuse", type=Path, help="Переиспользовать успешные результаты подходящего отчёта")
    args = parser.parse_args(argv)
    plan_only = args.list or args.plan_json or args.explain_json
    report_path = None if plan_only else args.report
    reuse_path = None if plan_only else args.reuse
    report = {
        "event": args.event, "level": args.level, "base": args.base, "head": None, "changed": None,
        "prHead": args.pr_head,
        "prBaseBranch": args.pr_base_branch,
        "key": None, "checks": [], "status": "running", "reason": None,
    }
    protected_values = set(shared_environment().values()) if report_path else set()

    def redact(text):
        return redact_environment(text, protected_values)

    locks = ExitStack()
    try:
        root = args.project.resolve()
        locks.enter_context(checks_reader(root))
        # Если источник и назначение совпадают, сначала сохраняем предыдущий снимок в памяти.
        previous = load_previous(reuse_path)
        if report_path:
            write_report(report_path, report)
        artifacts = (report_path, reuse_path)
        configuration, sources = configuration_layers(root)
        if args.entry:
            args.event = {"manual": "manual", "turn": "agent_turn_completed", "ready": "task_completed"}[args.entry]
            if args.entry == "manual" and "manual" not in configuration["workflow"]:
                # Для установленного профиля до добавления отдельного ручного события.
                args.event = "scheduled"
            if args.entry != "manual" and not args.base and not args.changed:
                args.base = configuration["config"].get("comparisonBase")
        candidate = None
        if args.pr_head is not None:
            if args.changed:
                raise ValueError("Список путей PR определяется кандидатом, --changed недопустим")
            candidate = pr_candidate(root, args.event, args.base, args.pr_head, args.pr_base_branch)
        elif args.pr_base_branch is not None:
            raise ValueError("--pr-base-branch требует --pr-head")
        if args.base and not candidate:
            args.base = comparison_revision(root, args.base, allow_unavailable=bool(args.entry))
        changed = paths_for_plan(root, args, artifacts, candidate)
        selection = decisions(configuration, args.event, args.level, changed, root)
        group, scope, entries = selection
        selected = [entry["check"] for entry in entries if entry["selected"]]
        required = sorted({item for entry in entries if entry["selected"] for item in entry["requires"]})
        configured = bool(configuration["checks"])
        code_configured = any(
            entry["kind"] in CODE_KINDS and configuration["checks"][entry["check"]]["severity"] == "blocking"
            for entry in entries
        )
        report.update(event=args.event, base=args.base, changed=changed, group=group, scope=scope)
        if args.list:
            print("\n".join(selected))
            return 0
        if args.plan_json:
            print(json.dumps([
                {"check": name, "requires": configuration["checks"][name].get("requires", [])}
                for name in selected
            ], indent=2))
            return 0
        if args.explain_json:
            head = candidate or comparison_revision(root, "HEAD", allow_unavailable=True)
            print(json.dumps({
                "project": str(root), "head": head,
                "prHead": args.pr_head, "prBaseBranch": args.pr_base_branch, "event": args.event, "level": args.level,
                "group": group, "scope": scope, "base": args.base,
                "changeList": str(args.changed) if args.changed else None,
                "changed": changed, "checks": entries, "requires": required, "sources": sources,
                "status": "planned" if configured else "not_configured",
                "codeConfigured": code_configured,
            }, indent=2))
            return 0
        if not configured:
            print("Нет настроенных проверок.")
            if report_path:
                write_report(report_path, {**report, "status": "not_configured"})
            return int(args.entry not in ("turn", "manual"))
        if changed and any(NON_UTF8.search(path) for path in changed):
            print("В списке есть путь не в UTF-8; используется вся группа проверок.", flush=True)
        key = None
        start_head = candidate or comparison_revision(root, "HEAD", allow_unavailable=True)
        snapshot = snapshot_key(root, start_head.encode(), artifacts) if start_head else None
        if report_path or reuse_path:
            head = candidate.encode("ascii") if candidate else git(root, "rev-parse", "HEAD")
            report["head"] = head.decode("ascii").strip()
            key = evidence_key(root, configuration, args, changed, head=head, artifacts=artifacts, snapshot=snapshot)
        dependencies = {item: dependency_fingerprint(root, item) for item in required} if key else {}
        declarations = {
            name: configuration["checks"][name]["inputs"] for name in selected
            if configuration["checks"][name].get("inputs")
        }
        inputs = {name: check_inputs_key(root, declaration) for name, declaration in declarations.items()}
        protected_values.update(
            os.environ.get(variable) for declaration in declarations.values() for variable in declaration.get("env", [])
        )
        records = run_checks(root, configuration, selected, matching_successes(previous, key), dependencies, inputs, redact)
        for record in records:
            if record["outcome"] != "passed":
                continue
            name = record["check"]
            if ((name in inputs and check_inputs_key(root, declarations[name]) != inputs[name])
                    or any(not dependency_available(root, item) for item in record["dependencies"])):
                message = "Объявленные входы или зависимости изменились во время прогона"
                record.update(outcome="invalidated", code=None, reason=message)
                print(f"{name}: {message}", file=sys.stderr)
        blocking = {record["outcome"] for record in records if record["blocking"]}
        status = next((outcome for outcome in ("failed", "unavailable", "invalidated") if outcome in blocking),
                      "passed" if selected else "not_applicable")
        if not selected:
            print("Нет применимых проверок.")
        if candidate and pr_candidate(root, args.event, args.base, args.pr_head, args.pr_base_branch) != candidate:
            raise ValueError("Кандидат PR изменился во время проверки")
        reason = None
        final_head = candidate or comparison_revision(root, "HEAD", allow_unavailable=True)
        invalidated = final_head != start_head or (
            final_head is not None and snapshot_key(root, final_head.encode(), artifacts) != snapshot
        )
        if not candidate and not invalidated:
            final_config = load_configuration(root)
            final_changed = paths_for_plan(root, args, artifacts, candidate)
            invalidated = (final_config != configuration or final_changed != changed
                           or decisions(final_config, args.event, args.level, final_changed, root) != selection)
        if invalidated:
            status = "invalidated"
            reason = "Выбор проверок или состояние рабочего дерева изменились во время прогона"
        if (status in ("passed", "not_applicable") and
                (args.level or args.event in ("task_completed", *PR_EVENTS)) and not code_configured):
            status = "not_configured"
            reason = "В группе готовности не настроена блокирующая проверка кода"
        if reason:
            print(reason, file=sys.stderr)
        if os.environ.get("MUAGBA_MONITOR_CHECKS") == "1":
            # Display data only. Do not copy command output, reasons or inputs.
            print("MUAGBA_CHECKS " + json.dumps([
                {k: item[k] for k in ("check", "outcome", "duration_ms", "reused") if k in item}
                for item in records
            ]), flush=True)
        if report_path:
            write_report(report_path, {
                **report, "status": status, "key": key if status in ("passed", "failed", "unavailable") else None,
                "checks": records, "reason": reason,
            })
        return int(status not in ("passed", "not_applicable"))
    except (OSError, ValueError, KeyError, RuntimeError, subprocess.SubprocessError) as exc:
        if report_path:
            try:
                write_report(report_path, {**report, "status": "error", "reason": redact(str(exc))})
            except OSError as report_error:
                print(f"Не удалось сохранить отчёт {report_path}: {report_error}", file=sys.stderr)
        print(f"Проверки MUAGBA: {exc}", file=sys.stderr)
        return 2
    finally:
        locks.close()


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        if isinstance(stream, TextIOWrapper):
            stream.reconfigure(encoding="utf-8", errors="backslashreplace")
    sys.exit(main())
