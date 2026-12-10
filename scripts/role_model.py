#!/usr/bin/env python3
"""PreToolUse: Agent — модель роли базы задаёт роль, а не вызов.

Координатор, передающий `model` в вызов роли, молча отменяет выбор по шагу
(ADR-0020): у наставника 27.11 `implementer-deep` шёл на Sonnet по задачам
с риском (С2-T17 вернулся с гонкой), 01.12 приёмка на Sonnet ушла на Opus —
$22 вместо ~$13 за одну задачу. Правило «вызовом не передавай» было, его
не держали.

Отказ — только когда роль из плагина (`muagba-base:<роль>`) и `model` не
совпадает с моделью роли. Своя роль проекта (`.opencode/agents/`) и
`effort` не трогаются: effort вызову разрешён правилами (поиск причины
сбоя — high). Сняты ограничения агентов (guards_switch off) — no-op.
"""
import json
import os
import re
import subprocess
import sys

PREFIX = "muagba-base:"
AGENTS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "agents")


def fam(m):
    m = (m or "").lower()
    for f in ("opus", "sonnet", "haiku", "fable"):
        if f in m:
            return f
    return m


def role_model(name):
    try:
        with open(os.path.join(AGENTS, name + ".md"), encoding="utf-8") as f:
            text = f.read()
    except OSError:
        return None
    fm = text.split("---", 2)[1] if text.startswith("---") else ""
    m = re.search(r"^model:\s*(\S+)", fm, re.M)
    return m.group(1) if m else None


def variants(name):
    """Роли того же семейства (implementer, -deep, -light) с их моделями."""
    base = re.sub(r"-(deep|light)$", "", name)
    out = []
    for r in (base, base + "-deep", base + "-light"):
        if r != name:
            m = role_model(r)
            if m:
                out.append(f"{r} ({m})")
    return out


def guards_off(cwd):
    try:
        c = subprocess.run(["git", "-C", cwd, "rev-parse", "--path-format=absolute",
                            "--git-common-dir"], capture_output=True, text=True,
                           timeout=5).stdout.strip()
    except Exception:
        c = ""
    if c:
        return os.path.exists(os.path.join(c, "muagba-guards-off"))
    return os.path.exists(os.path.join(cwd, ".opencode", "muagba-guards-off"))


def main():
    try:
        data = json.load(sys.stdin)
    except Exception:
        return 0
    inp = data.get("tool_input") or {}
    st = inp.get("subagent_type") or ""
    want = inp.get("model")
    if not want or not st.startswith(PREFIX):
        return 0
    name = st[len(PREFIX):]
    have = role_model(name)
    if not have or fam(want) == fam(have):
        return 0
    if guards_off(data.get("cwd") or os.getcwd()):
        return 0
    other = variants(name)
    alt = ("Нужна другая модель — возьми роль: " + ", ".join(other) + "."
           if other else "Другой ступени у этой роли нет: она идёт на своей модели.")
    sys.stderr.write(
        f"Запрещено: model: \"{want}\" в вызове {st}.\n"
        f"Модель задаёт роль: {name} — {have} (AGENTS.md, «Кому отдать работу»).\n"
        f"Что делать: убери model из вызова. {alt}\n"
        "effort передавать можно.\n")
    return 2


if __name__ == "__main__":
    sys.exit(main())
