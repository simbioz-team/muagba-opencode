#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
if [ ! -x .venv/bin/python ]; then
    echo "Проверки MUAGBA: подготовьте окружение командой make setup" >&2
    exit 2
fi

case "${1:-}" in
    --event|--level|--entry) exec .venv/bin/python -m src.checks.workflow "$@" ;;
    --ready) entry=ready; shift ;;
    *) entry=manual ;;
esac
if [ "$entry" = manual ] && [[ "${MUAGBA_GATE_EVENT:-}" = Stop || "${MUAGBA_GATE_EVENT:-}" = SubagentStop ]]; then
    entry=turn
fi
comparison=()
if [ "$entry" != manual ]; then
    if [ -n "${MUAGBA_GATE_BASE:-}" ]; then
        comparison=(--base "$MUAGBA_GATE_BASE")
    elif [ -n "${MUAGBA_GATE_CHANGED:-}" ]; then
        comparison=(--changed "$MUAGBA_GATE_CHANGED")
    fi
fi
exec .venv/bin/python -m src.checks.workflow --entry "$entry" "${comparison[@]}" "$@"
