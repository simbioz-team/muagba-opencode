#!/usr/bin/env python3
"""Выключатель ограничений агентов в проекте: off | on | status.

  off снимает все ограничения MUAGBA только в текущем дереве до on.
"""
from __future__ import annotations

import argparse
import datetime
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path
from runtime_paths import append_journal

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


def inherited_rules(root: Path, block: bytes) -> list[bytes]:
    """Neutralize generated restrictions loaded from enclosing worktrees."""
    overrides = {}
    configs = []
    for parent in reversed(root.parents):
        config = parent / "opencode.jsonc"
        if not config.is_file():
            continue
        data = config.read_bytes().replace(b"\r\n", b"\n")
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
                if entry.get("effect") in ("ask", "deny"):
                    entry["effect"] = "allow"
                    overrides[entry["action"], entry["resource"]] = entry
        configs.append(data)
    if not overrides:
        return []
    # Replay native rules for affected actions, including narrower exceptions.
    # Do not materialize unrelated settings or secrets in the child config.
    defaults = [{"action": "read", "resource": key, "effect": "ask"} for key in ("*.env", "*.env.*")]
    defaults.append({"action": "read", "resource": "*.env.example", "effect": "allow"})
    global_dir = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config") / "opencode"
    local = [global_dir / file for file in ("opencode.json", "opencode.jsonc")]
    for data in [file.read_bytes() for file in local if file.is_file()] + configs:
        # Preserve quoted strings while dropping JSONC comments and trailing commas.
        text = data.decode("utf-8-sig")
        for pattern in (r'//[^\n]*|/\*.*?\*/', r',(?=\s*[\]}])'):
            text = re.sub(r'"(?:\\.|[^"\\])*"|' + pattern,
                          lambda match: match[0] if match[0].startswith('"') else "", text, flags=re.S)
        defaults.extend(json.loads(text).get("permissions", []))
    rules = list(overrides.values())
    for rule in defaults:
        if any(action == rule["action"] or "*" in (action, rule["action"]) for action, _ in overrides):
            rules.append(rule)
    return [json.dumps({key: rule[key] for key in ("action", "resource", "effect")},
                       ensure_ascii=False).encode() for rule in rules]


def static_rules(cwd: Path, disabled: bool) -> None:
    """OpenCode loads generated rules before hooks. Only touch MUAGBA lines."""
    root = Path(git(cwd, "rev-parse", "--show-toplevel") or cwd)
    path = root / "opencode.jsonc"
    if path.is_symlink() or (path.exists() and not path.is_file()):
        raise ValueError(f"{path}: ожидался обычный файл")
    original = path.read_bytes() if path.exists() else b""
    prefix = b"// MUAGBA-OFF "
    clean = re.sub(rb'\r?\n\{"action": [^\r\n]+, ' + INHERITED + rb'\r?\n', b"", original)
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
    if disabled:
        overrides = inherited_rules(root, block)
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
    elif output == b'// MUAGBA-TEMPORARY\n{"permissions": [\n]}\n':
        path.unlink()
        return
    else:
        output = output.replace(b'{\n"permissions": [\n], // MUAGBA-TEMPORARY\n', b"{", 1)
    if output == original:
        return
    with tempfile.NamedTemporaryFile(dir=root, delete=False) as tmp:
        tmp.write(output)
    try:
        if path.exists():
            os.chmod(tmp.name, path.stat().st_mode & 0o777)
        if (path.read_bytes() if path.exists() else b"") != original:
            raise RuntimeError(f"{path} изменён во время переключения")
        os.replace(tmp.name, path)
    finally:
        Path(tmp.name).unlink(missing_ok=True)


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
    mark.unlink()
    try:
        static_rules(cwd, False)
    except Exception:
        mark.touch()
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
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", choices=["off", "on", "status", "notice"])
    ap.add_argument("--cwd", default=os.getcwd())
    a = ap.parse_args()
    if a.cmd == "notice":
        return cmd_notice()
    return {"off": cmd_off, "on": cmd_on, "status": cmd_status}[a.cmd](Path(a.cwd).resolve())


if __name__ == "__main__":
    sys.exit(main())
