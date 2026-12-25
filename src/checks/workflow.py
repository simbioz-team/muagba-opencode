"""Исполнение проектного набора проверок по событию и затронутым путям."""

import argparse
from datetime import datetime, timezone
from fnmatch import fnmatchcase
from hashlib import file_digest, sha256
from io import TextIOWrapper
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
from tempfile import TemporaryFile
import time

from src.configuration.manifest import read_project_configuration, read_project_manifest


ROOT = Path(__file__).resolve().parents[2]
SCHEMA = Path(__file__).with_name("schema.json")
FILES = ("config", "checks", "groups", "workflow", "readiness")
DEPENDENCY_PATHS = {"node": "node_modules", "python": ".venv"}


def load_configuration(root):
    schema = json.loads(SCHEMA.read_text(encoding="utf-8"))
    installed = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]
    manifest = read_project_manifest(root)
    if not manifest:
        raise ValueError(".muagba/manifest.json: проектная конфигурация не настроена")
    result = {}
    for name in FILES:
        filename = f"checks/{name}.yaml"
        result[name] = read_project_configuration(
            root, filename, installed, [1], schema["$defs"][name], manifest=manifest,
        )["value"]
    checks = result["checks"]
    groups = result["groups"]
    for name, members in groups.items():
        unknown = set(members) - checks.keys()
        if unknown:
            raise ValueError(f"groups.yaml: {name}: неизвестные проверки: {', '.join(sorted(unknown))}")
    for section in ("workflow", "readiness"):
        for name, rule in result[section].items():
            if rule["group"] not in groups:
                raise ValueError(f"{section}.yaml: {name}: неизвестная группа {rule['group']}")
    return result


def changed_files(root, base):
    if not base:
        return None
    result = subprocess.run(
        ["git", "diff", "--name-only", "--no-renames", "-z", base, "--"],
        cwd=root,
        check=True,
        stdout=subprocess.PIPE,
    )
    return sorted(set(filter(None, (result.stdout + untracked_paths(root)).decode().split("\0"))))


def untracked_paths(root):
    return subprocess.check_output(
        ["git", "ls-files", "-z", "--others", "--exclude-standard"], cwd=root,
    )


def select_checks(configuration, event, changed=None):
    workflow = configuration["workflow"][event]
    group = configuration["groups"][workflow["group"]]
    checks = configuration["checks"]
    if workflow["scope"] != "affected" or changed is None:
        return group

    def covers(check, path):
        return any(fnmatchcase(path, pattern) for pattern in checks[check].get("paths", []))

    if any(not any(covers(check, path) for check in group) for path in changed):
        # Новый или неизвестный путь не даёт оснований пропустить проверку.
        return group
    return [check for check in group if not checks[check].get("paths") or any(covers(check, path) for path in changed)]


def run_checks(root, configuration, selected, reused=None, dependency_keys=None):
    reused = reused or {}
    dependency_keys = dependency_keys or {}
    records = []
    for name in selected:
        check = configuration["checks"][name]
        dependencies = {key: dependency_keys.get(key) for key in check.get("requires", [])}
        if (name in reused and all(dependencies.values()) and reused[name]["dependencies"] == dependencies
                and reused[name]["blocking"] == (check["severity"] == "blocking")):
            records.append({**reused[name], "reused": True})
            continue
        started_at = datetime.now(timezone.utc).isoformat()
        start = time.monotonic()
        print(f"==> {name}", flush=True)
        with TemporaryFile() as output:
            reason = None
            try:
                status = subprocess.run(
                    check["command"], cwd=root, timeout=check["timeout"], check=False,
                    stdout=output, stderr=subprocess.STDOUT,
                ).returncode
                outcome = "passed" if status == 0 else "failed"
                if status:
                    reason = f"команда завершилась с кодом {status}"
            except (OSError, subprocess.TimeoutExpired) as exc:
                print(exc, file=sys.stderr)
                status = None
                outcome = "unavailable"
                reason = str(exc)
            if reason:
                output.seek(max(0, output.tell() - 4096))
                tail = output.read().decode("utf-8", errors="replace").strip()
                if tail:
                    reason = f"{reason}\n{tail}"
            output.seek(0)
            shutil.copyfileobj(TextIOWrapper(output, encoding="utf-8", errors="replace"), sys.stdout)
            sys.stdout.flush()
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


def evidence_key(root, configuration, args, changed):
    head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root)
    base = subprocess.check_output(["git", "rev-parse", args.base], cwd=root) if args.base else None
    diff = subprocess.check_output(["git", "diff", "--binary", "HEAD", "--"], cwd=root)
    untracked = untracked_paths(root)
    digest = sha256(head)
    if base:
        digest.update(base)
    digest.update(sha256(diff).digest())
    for name in filter(None, untracked.decode().split("\0")):
        file = root / name
        content = os.readlink(file).encode() if file.is_symlink() else file.read_bytes()
        digest.update(sha256(name.encode() + b"\0" + str(file.lstat().st_mode).encode() + b"\0" + content).digest())
    tools = {}
    for name in ("git", "bash", "node", "npm", "uv"):
        path = shutil.which(name)
        if path:
            version = subprocess.run([path, "--version"], capture_output=True, text=True, timeout=5, check=False)
            tools[name] = [path, version.stdout.splitlines()[:1], version.returncode]
    digest.update(json.dumps({
        "configuration": configuration,
        "event": args.event,
        "level": args.level,
        "base": args.base,
        "changed": changed,
        "platform": platform.platform(),
        "python": sys.version,
        "root": str(root),
        "environment": {name: os.environ.get(name) for name in ("PATH", "CI", "LANG", "LC_ALL", "NODE_ENV", "PYTHONPATH")},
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


def load_previous(path, key):
    if not path or not path.is_file():
        return {}
    try:
        report = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    if not isinstance(report, dict) or report.get("key") != key or not isinstance(report.get("checks"), list):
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


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--event")
    mode.add_argument("--level", help="Уровень готовности из readiness.yaml")
    parser.add_argument("--base")
    parser.add_argument("--project", type=Path, default=Path.cwd())
    parser.add_argument("--changed", type=Path, help="Список затронутых путей, по одному на строку")
    plan = parser.add_mutually_exclusive_group()
    plan.add_argument("--list", action="store_true")
    plan.add_argument("--plan-json", action="store_true")
    parser.add_argument("--report", type=Path)
    parser.add_argument("--reuse", type=Path, help="Переиспользовать успешные результаты подходящего отчёта")
    args = parser.parse_args(argv)
    try:
        root = args.project.resolve()
        configuration = load_configuration(root)
        changed = args.changed.read_text().splitlines() if args.changed else changed_files(root, args.base)
        selected = (
            configuration["groups"][configuration["readiness"][args.level]["group"]]
            if args.level
            else select_checks(configuration, args.event, changed)
        )
        if args.list:
            print("\n".join(selected))
            return 0
        if args.plan_json:
            print(json.dumps([
                {"check": name, "requires": configuration["checks"][name].get("requires", [])}
                for name in selected
            ], indent=2))
            return 0
        key = evidence_key(root, configuration, args, changed) if args.report or args.reuse else None
        required = {item for name in selected for item in configuration["checks"][name].get("requires", [])}
        dependencies = {item: dependency_key(root / DEPENDENCY_PATHS[item]) for item in required} if key else {}
        records = run_checks(root, configuration, selected, load_previous(args.reuse, key), dependencies)
        if args.report:
            head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root, text=True).strip()
            args.report.parent.mkdir(parents=True, exist_ok=True)
            args.report.write_text(json.dumps({
                "event": args.event, "level": args.level, "head": head, "base": args.base,
                "changed": changed, "key": key, "checks": records,
            }, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        return int(any(record["blocking"] and record["outcome"] != "passed" for record in records))
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as exc:
        print(f"Проверки MUAGBA: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
