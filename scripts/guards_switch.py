#!/usr/bin/env python3
"""Выключатель ограничений агентов в проекте: off | on | status.

  off снимает все ограничения MUAGBA только в текущем дереве до on.
"""
from __future__ import annotations

import argparse
import datetime
import fcntl
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path
from runtime_paths import RuntimePaths, append_journal

MARK = "muagba-guards-off"


def git(cwd: Path, *args: str) -> str:
    try:
        r = subprocess.run(["git", "-C", str(cwd), *args], capture_output=True, text=True)
    except OSError:
        return ""
    return r.stdout.strip() if r.returncode == 0 else ""


def mark_path(cwd: Path) -> Path:
    """Пометка рабочего дерева, которому принадлежит cwd. Вне git — в .opencode/."""
    common = git(cwd, "rev-parse", "--path-format=absolute", "--git-dir")
    if common:
        return Path(common) / MARK
    return cwd / ".opencode" / MARK


def is_off(cwd: Path) -> bool:
    return mark_path(cwd).is_file()


STARTS = {"// muagba:начало базовых разрешений", "// muagba:начало обязательных запретов"}
END = "// muagba:конец"
INHERITED = b"// MUAGBA-INHERITED"
PREFIX = b"// MUAGBA-OFF "


def without_overrides(data: bytes) -> bytes:
    return re.sub(rb'\r?\n\{"action": [^\r\n]+, ' + INHERITED + rb'\r?\n', b"", data)


def permission_entries(data: bytes) -> list[dict]:
    text = data.decode("utf-8-sig")
    for pattern in (r'//[^\n]*|/\*.*?\*/', r',(?=\s*[\]}])'):
        text = re.sub(r'"(?:\\.|[^"\\])*"|' + pattern,
                      lambda match: match[0] if match[0].startswith('"') else "", text, flags=re.S)
    return json.loads(text).get("permissions", [])


def inherited_rules(root: Path, block: bytes, disabled: bool) -> list[bytes]:
    """Derive both modes from the original rules, independent of switch order."""
    overrides = {}
    configs = []
    for parent in reversed(root.parents):
        config = parent / "opencode.jsonc"
        if not config.is_file():
            continue
        data = without_overrides(config.read_bytes()).replace(b"\r\n", b"\n")
        data = b"".join(line.removeprefix(PREFIX) for line in data.splitlines(keepends=True))
        original = data
        managed = []
        for start in STARTS:
            if start.encode() in data:
                body, end, _ = data.split(start.encode(), 1)[1].partition(END.encode())
                if not end:
                    raise ValueError(f"{config}: незакрытый блок MUAGBA")
                managed.append(body)
        sample = block.replace(b"\r\n", b"\n")
        if sample and sample in data:
            managed = [sample]
        for part in managed:
            data = data.replace(part, b"", 1)
            for line in part.splitlines():
                if not line.strip().startswith(b"{"):
                    continue
                entry = json.loads(line.strip().rstrip(b","))
                if not disabled or entry.get("effect") in ("ask", "deny"):
                    entry["effect"] = "allow"
                    overrides[entry["action"], entry["resource"]] = entry
        configs.append(data if disabled else original)
    if not overrides:
        return []
    # Replay native rules for affected actions, including narrower exceptions.
    # Do not materialize unrelated settings or secrets in the child config.
    defaults = [{"action": "read", "resource": key, "effect": "ask"} for key in ("*.env", "*.env.*")]
    defaults.append({"action": "read", "resource": "*.env.example", "effect": "allow"})
    global_dir = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config") / "opencode"
    local = [global_dir / file for file in ("opencode.json", "opencode.jsonc")]
    if disabled:
        configs = [file.read_bytes() for file in local if file.is_file()] + configs
    else:
        defaults = []
    for data in configs:
        defaults.extend(permission_entries(data))
    rules = list(overrides.values()) if disabled else []
    # A replayed wildcard may otherwise supersede a later, more specific user deny.
    replay_all = any("*" in rule["action"] for rule in defaults) or any("*" in action for action, _ in overrides)
    for rule in defaults:
        if replay_all or any(action == rule["action"] for action, _ in overrides):
            rules.append(rule)
    return [json.dumps({key: rule[key] for key in ("action", "resource", "effect")},
                       ensure_ascii=False).encode() for rule in rules]


def render_rules(root: Path, original: bytes, disabled: bool, restore_parent: bool) -> bytes:
    """OpenCode loads generated rules before hooks. Only touch MUAGBA lines."""
    prefix = PREFIX
    clean = without_overrides(original)
    lines = clean.splitlines(keepends=True)
    template = Path(__file__).resolve().parents[1] / "template/opencode.jsonc"
    # Before the first update the template array has no ownership markers.
    # Recognize it only as a whole; never infer ownership from a single rule.
    restored = b"".join(line.removeprefix(prefix) for line in lines)
    block = b""
    if template.is_file():
        sample = template.read_bytes()
        block = sample.split(b'"permissions": [', 1)[1].split(b"\n  ]", 1)[0].strip(b"\n")
        if b"\r\n" in original:
            block = block.replace(b"\n", b"\r\n")
    first = restored.find(block) if block and restored.count(block) == 1 else -1
    offset = 0
    inside = False
    result = []
    for line in lines:
        raw = line.removeprefix(prefix)
        marker = raw.decode("utf-8").strip()
        if marker in STARTS:
            if inside:
                raise ValueError("Вложенные блоки MUAGBA")
            inside = True
        elif marker == END:
            inside = False
        elif inside or (0 <= first <= offset < first + len(block)):
            if raw.lstrip().startswith(b"{"):
                line = prefix + raw if disabled else raw
        result.append(line)
        offset += len(raw)
    if inside:
        raise ValueError("Незакрытый блок MUAGBA")
    output = b"".join(result)
    if disabled or restore_parent:
        overrides = inherited_rules(root, block, disabled)
        if overrides:
            # Place these before the worktree's own settings, never after user rules.
            if not output:
                output = b'// MUAGBA-TEMPORARY\n{"permissions": [\n]}\n'
            array = re.search(rb'"permissions"\s*:\s*\[', output)
            if not array:
                output = output.replace(b"{", b'{\n"permissions": [\n], // MUAGBA-TEMPORARY\n', 1)
                array = re.search(rb'"permissions"\s*:\s*\[', output)
            if not array:
                raise ValueError("Не найден объект конфигурации")
            eol = b"\r\n" if b"\r\n" in output else b"\n"
            at = array.end()
            header = b"".join(eol + rule + b", " + INHERITED + eol for rule in overrides)
            output = output[:at] + header + output[at:]
            return output
    if output == b'// MUAGBA-TEMPORARY\n{"permissions": [\n]}\n':
        return b""
    return output.replace(b'{\n"permissions": [\n], // MUAGBA-TEMPORARY\n', b"{", 1)


def replace_config(path: Path, original: bytes, output: bytes) -> None:
    if not output:
        if path.read_bytes() != original:
            raise RuntimeError(f"{path} изменён во время переключения")
        path.unlink()
        return
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
        tmp.write(output)
    try:
        if path.exists():
            os.chmod(tmp.name, path.stat().st_mode & 0o777)
        if (path.read_bytes() if path.exists() else b"") != original:
            raise RuntimeError(f"{path} изменён во время переключения")
        os.replace(tmp.name, path)
    finally:
        Path(tmp.name).unlink(missing_ok=True)


def static_rules(cwd: Path, disabled: bool) -> None:
    paths = RuntimePaths(cwd)
    root = paths.tree if paths.common else cwd
    trees = {d for d in paths.trees if d.is_dir() and (d / ".git").exists()} | {root}
    changes = []
    for tree in sorted(trees, key=lambda d: len(d.parts), reverse=disabled):
        if tree != root and root not in tree.parents:
            continue
        path = tree / "opencode.jsonc"
        if path.is_symlink() or (path.exists() and not path.is_file()):
            raise ValueError(f"{path}: ожидался обычный файл")
        original = path.read_bytes() if path.exists() else b""
        off = disabled if tree == root else is_off(tree)
        restore = any(parent in trees and is_off(parent) for parent in tree.parents)
        output = render_rules(tree, original, off, restore)
        if output != original:
            changes.append((path, original, output))
    # Protect descendants before removing rules; restore ancestors first on enable.
    written = []
    try:
        for path, original, output in changes:
            replace_config(path, original, output)
            written.append((path, original, output))
    except Exception:
        for path, original, output in reversed(written):
            replace_config(path, output, original)
        raise


def load(p: Path) -> dict:
    try:
        d = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return d if isinstance(d, dict) else {}


def log_event(cwd: Path, decision: str) -> None:
    if os.environ.get("MUAGBA_NO_LOG"):
        return
    rec = {"ts": datetime.datetime.now().isoformat(timespec="seconds"),
           "event": "guards", "decision": decision}
    append_journal(cwd, rec)


def cmd_off(cwd: Path) -> int:
    mark = mark_path(cwd)
    if mark.is_file():
        static_rules(cwd, True)
        print(f"Ограничения уже сняты (с {load(mark).get('since', '?')}).")
        return 0
    mark.parent.mkdir(parents=True, exist_ok=True)
    mark.write_text(json.dumps({
        "since": datetime.datetime.now().isoformat(timespec="seconds"),
        "by": "human",
    }, ensure_ascii=False) + "\n", encoding="utf-8")
    try:
        static_rules(cwd, True)
    except Exception:
        mark.unlink()
        raise
    log_event(cwd, "off")
    print("Ограничения MUAGBA сняты в этом рабочем дереве.")
    print("Вернуть: ./.opencode/guards on")
    return 0


def cmd_on(cwd: Path) -> int:
    mark = mark_path(cwd)
    if not mark.is_file():
        static_rules(cwd, False)
        print("Ограничения и так действуют.")
        return 0
    saved = mark.read_bytes()
    mark.unlink()
    try:
        static_rules(cwd, False)
    except Exception:
        mark.write_bytes(saved)
        raise
    log_event(cwd, "on")
    print("Ограничения агентов действуют.")
    return 0


def cmd_status(cwd: Path) -> int:
    mark = mark_path(cwd)
    if mark.is_file():
        print(f"Ограничения сняты с {load(mark).get('since', '?')}. Вернуть: ./.opencode/guards on")
    else:
        print("Ограничения действуют.")
    return 0


def cmd_notice() -> int:
    """Совместимость со старым SessionStart-хуком. В OpenCode notice делает плагин."""
    try:
        inp = json.load(sys.stdin)
    except ValueError:
        inp = {}
    cwd = Path(inp.get("cwd") or os.getcwd())
    mark = mark_path(cwd)
    if not mark.is_file():
        return 0
    msg = (f"⚠ Ограничения агентов в этом проекте сняты с {load(mark).get('since', '?')}: "
           "отключены все ограничения MUAGBA в этом рабочем дереве. "
           "Вернуть — человек: ! ./.opencode/guards on")
    print(msg)
    return 0


def main() -> int:
    # OpenCode passes a shell command with -c. Never evaluate that string.
    if len(sys.argv) == 3 and sys.argv[1] in ("-c", "-lc"):
        match = re.fullmatch(r"(?:(?:bash[ \t]+)?(?:\./)?\.opencode/)?guards[ \t]+(off|on)", sys.argv[2].strip())
        if not match:
            return 2
        sys.argv[1:] = [match[1]]
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", choices=["off", "on", "status", "notice", "verify-off"])
    ap.add_argument("--cwd", default=os.getcwd())
    a = ap.parse_args()
    if a.cmd == "notice":
        return cmd_notice()
    cwd = Path(a.cwd).resolve()
    if a.cmd == "verify-off":
        original = sys.stdin.buffer.read()
        if not is_off(cwd) or render_rules(cwd, original, True, False) != original:
            return 1
        sys.stdout.buffer.write(render_rules(cwd, original, False, False))
        return 0
    if a.cmd == "status":
        return cmd_status(cwd)
    common = git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir")
    lock = os.open(common or cwd, os.O_RDONLY)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX)
        return {"off": cmd_off, "on": cmd_on}[a.cmd](cwd)
    finally:
        os.close(lock)


if __name__ == "__main__":
    sys.exit(main())
