#!/usr/bin/env bash
# Запускает профиль проверок этого рабочего дерева через установленный MUAGBA.
set -euo pipefail
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
plugin=${MUAGBA_PLUGIN_ROOT:-}
if [[ ! -f "$plugin/src/checks/entry.py" && -x "$root/.opencode/plugin-root" ]]; then
    plugin=$(MUAGBA_PLUGIN_ROOT= "$root/.opencode/plugin-root")
fi
if [[ -z "$plugin" || ! -f "$plugin/src/checks/entry.py" ]]; then
    echo "Проверки MUAGBA: не найден совместимый пакет; запустите OpenCode или задайте MUAGBA_PLUGIN_ROOT" >&2
    exit 2
fi
cd -- "$plugin"
if ! .venv/bin/python -B -c 'import jsonschema, ruamel.yaml' 2>/dev/null; then
    if ! command -v uv >/dev/null; then
        echo "Проверки MUAGBA: нужен uv для подготовки окружения установленного пакета" >&2
        exit 2
    fi
    UV_PROJECT_ENVIRONMENT="$PWD/.venv" uv sync --locked --no-dev
fi
exec .venv/bin/python -B -m src.checks.entry "$root" "$@"
