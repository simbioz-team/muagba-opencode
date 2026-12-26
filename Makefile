PYTHON_VERSION := 3.12
UV_RUN := uv run --locked --offline --no-sync

.PHONY: setup check lint typecheck test-unit lint-python format-python typecheck-python lint-shell

setup:
	npm ci --no-audit --no-fund
	uv sync --locked --managed-python --python $(PYTHON_VERSION)

check:
	./.opencode/check.sh

lint:
	npm run lint

typecheck:
	npm run typecheck

test-unit:
	npm run test:unit
	$(UV_RUN) pytest

lint-python:
	$(UV_RUN) ruff check scripts template/.opencode/hooks

format-python:
	$(UV_RUN) ruff format --check scripts template/.opencode/hooks

typecheck-python:
	$(UV_RUN) mypy scripts template/.opencode/hooks

lint-shell:
	shellcheck scripts/*.sh
