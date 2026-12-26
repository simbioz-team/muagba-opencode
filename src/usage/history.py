"""Explicit OpenCode 2.6.7 fallback. Stop live writers before applying a backfill."""

import argparse
import json
import math
import os
import sqlite3
import stat
import subprocess
import sys
import time
from contextlib import closing
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
sys.path.insert(0, str(HERE.parents[1] / "scripts"))
from runtime_paths import RuntimePaths  # noqa: E402

# Project IDs can change across installations. Never match directory prefixes
# or count session totals. No verified fork boundary encoding in the local DB:
# fail closed on fork sessions rather than bill a copy with a new message ID.
QUERY = """
SELECT s.id, s.parent_id, m.id, m.type,
       json_extract(m.data,'$.agent'),
       json_extract(m.data,'$.model.providerID'),
       json_extract(m.data,'$.model.id'),
       json_extract(m.data,'$.model.variant'),
       json_extract(m.data,'$.time.created'),
       CASE WHEN m.type='assistant' THEN json_extract(m.data,'$.time.completed')
            ELSE m.time_updated END AS ended,
       json_extract(m.data,'$.error') IS NOT NULL OR
         coalesce(json_extract(m.data,'$.status')='failed',0),
       json_extract(m.data,'$.cost'),
       json_extract(m.data,'$.tokens.input'),
       json_extract(m.data,'$.tokens.output'),
       json_extract(m.data,'$.tokens.reasoning'),
       json_extract(m.data,'$.tokens.cache.read'),
       json_extract(m.data,'$.tokens.cache.write')
FROM project p JOIN session_v2 s ON s.project_id=p.id
JOIN session_message m ON m.session_id=s.id
WHERE p.worktree=? AND p.vcs='git'
  AND s.fork_session_id IS NULL AND s.fork_boundary IS NULL
  AND (m.type='assistant' OR
       (m.type='compaction' AND json_extract(m.data,'$.status') IN ('completed','failed')))
  AND ended>=? AND ended<?
"""


def readonly(path: Path) -> sqlite3.Connection:
    db = sqlite3.connect(path.resolve(strict=True).as_uri() + "?mode=ro", uri=True)
    db.execute("PRAGMA trusted_schema=OFF")
    return db


def usage(record: tuple, legacy: dict, estimate: bool) -> dict:
    (
        sid,
        parent,
        mid,
        source,
        agent,
        provider,
        model,
        variant,
        start,
        end,
        failed,
        cost,
        *counts,
    ) = record
    name = f"{provider}/{model}" if provider and model else None
    valid = [type(n) is int and 0 <= n < 2**63 for n in counts]
    fields = ("input", "output", "reasoning", "read", "write")
    binding = ("task", "assignment", "run", "step", "attempt", "requested", "nartaTask")
    return {
        **{key: legacy.get(key) for key in binding},
        **{key: n if ok else 0 for key, n, ok in zip(fields, counts, valid)},
        "id": f"{sid}:{mid}",
        "sessionID": sid,
        "parentID": parent,
        "source": source,
        "historical": True,
        "estimateCurrent": estimate,
        "agent": agent,
        "role": legacy.get("role") or agent,
        "provider": provider,
        "model": f"{name}#{variant}" if name and variant else name,
        "variant": variant,
        "contextWindow": None,
        "started": start,
        "at": end,
        "durationMs": end - start if type(start) is int and start <= end else None,
        "failed": bool(failed),
        "missingTokens": not all(valid),
        "cost": cost
        if isinstance(cost, (int, float)) and math.isfinite(cost) and cost >= 0
        else None,
    }


def local_config(directory: Path) -> tuple[int, int, int] | None:
    try:
        for parent in (directory.parent, directory):
            if not stat.S_ISDIR(parent.lstat().st_mode):
                raise ValueError("unsafe settings directory")
        info = (directory / "usage.yaml").lstat()
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(info.st_mode):
        raise ValueError("unsafe settings file")
    return info.st_dev, info.st_ino, info.st_ctime_ns


def request(command: list[str], **payload: object) -> dict:
    proc = subprocess.run(
        command,
        input=json.dumps({**payload, "config": {}}, allow_nan=False),
        capture_output=True,
        text=True,
        check=True,
    )
    return json.loads(proc.stdout)


def main() -> None:
    cli = argparse.ArgumentParser(description=__doc__)
    default = Path(os.getenv("XDG_DATA_HOME") or Path.home() / ".local/share")
    cli.add_argument("--db", type=Path, default=default / "opencode/opencode.db")
    cli.add_argument("--project", type=Path, default=Path.cwd())
    cli.add_argument(
        "--from", type=int, dest="since", default=0, help="inclusive Unix ms"
    )
    cli.add_argument(
        "--until", type=int, help="exclusive Unix ms; before live collection"
    )
    cli.add_argument(
        "--apply", action="store_true", help="write to ledger (default: dry-run)"
    )
    cli.add_argument(
        "--estimate-current",
        action="store_true",
        help="estimate using current API prices (not historical charges); requires --apply",
    )
    args = cli.parse_args()
    if args.estimate_current and not args.apply:
        cli.error("--estimate-current requires --apply")
    now = time.time_ns() // 1_000_000
    until = now if args.until is None else args.until
    if not 0 <= args.since < until <= now or (args.apply and args.until is None):
        cli.error(
            "expected a past [--from, --until) interval; --apply requires --until"
        )
    paths = RuntimePaths(args.project)
    if not paths.common:
        cli.error("expected a Git worktree")
    ledger = paths.shared_file("usage", "usage.sqlite3")
    if ledger.resolve() != ledger or ledger == args.db.resolve():
        cli.error("unsafe ledger path")

    existing = set()
    first_live = now
    if ledger.exists():
        with closing(readonly(ledger)) as db:
            for key, at, historical in db.execute(
                "SELECT id, at, json_extract(payload,'$.historical') FROM calls"
            ):
                existing.add(key)
                if not historical:
                    first_live = min(first_live, at)
    legacy: dict[str, dict] = {}
    for path in paths.history("usage", "usage.jsonl"):
        if path.is_file():
            with path.open(encoding="utf-8") as stream:
                for line in stream:
                    if line.strip():
                        old = json.loads(line)
                        legacy.setdefault(old["id"], old)
                        first_live = min(first_live, old["at"])

    rows = []
    skipped = 0
    with closing(readonly(args.db)) as db:
        for record in db.execute(QUERY, (str(paths.project), args.since, until)):
            key = f"{record[0]}:{record[2]}"
            if key in existing:
                continue
            # Legacy compactions use event IDs, not message IDs.
            if record[3] == "compaction" and until > first_live:
                skipped += 1
                continue
            rows.append(usage(record, legacy.get(key, {}), args.estimate_current))
            existing.add(key)
    result = {
        "dryRun": not args.apply,
        "pricing": "current API estimate, not historical charges"
        if args.estimate_current
        else None,
        "candidates": len(rows),
        "skippedCompactions": skipped,
        "maxCompactionUntil": first_live,
        "inserted": 0,
    }
    if args.apply and rows:
        directory = paths.local_settings
        settings = local_config(directory)
        command = ["python3", "-I", str(HERE / "ledger.py"), str(ledger)]
        if settings is not None:
            command = [
                "node",
                str(HERE / "history-bridge.mjs"),
                str(ledger),
                str(directory),
            ]
        if args.estimate_current:
            prepared = {}
            for model in sorted({r["model"].split("#")[0] for r in rows if r["model"]}):
                prepared[model] = request(command, action="prepare", model=model)
            for row in rows:
                if row["model"]:
                    row["prepared"] = prepared[row["model"].split("#")[0]]
        if local_config(directory) != settings:
            raise ValueError("settings changed during import")
        result["inserted"] = request(command, action="append", rows=rows)["inserted"]
    print(json.dumps(result))


if __name__ == "__main__":
    try:
        main()
    except (
        OSError,
        sqlite3.Error,
        subprocess.SubprocessError,
        KeyError,
        TypeError,
        ValueError,
    ):
        sys.exit(
            "History import failed: check source schema, usage history, ledger permissions "
            "and local usage.yaml (requires Node.js 22.18+ and package dependencies)"
        )
