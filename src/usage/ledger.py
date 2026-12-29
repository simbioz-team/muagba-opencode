"""One request per process; SQLite is shared by all sessions of the project."""

import grp
import json
import os
import pwd
import sqlite3
import stat
import sys
from contextlib import closing
from functools import cache
from pathlib import Path


@cache
def private_group(gid: int) -> bool:
    """Allow 0775 checkouts under a Unix user-private primary group."""
    user = pwd.getpwuid(os.geteuid())
    if gid != user.pw_gid:
        return False
    group = grp.getgrgid(gid)
    return (
        group.gr_name == user.pw_name
        and not set(group.gr_mem) - {user.pw_name}
        and all(p.pw_uid == user.pw_uid or p.pw_gid != gid for p in pwd.getpwall())
    )


def secure_path(path: Path) -> None:
    if not path.is_absolute() or ".." in path.parts or not path.name:
        raise ValueError("Expected an absolute ledger path without '..'")
    uid = os.geteuid()
    # SQLite reopens files by name. No other user may replace a checked
    # component. Sticky ancestors (e.g. /tmp) protect our owned descendants.
    for parent in reversed(path.parents):
        try:
            parent.mkdir(mode=0o700)
        except FileExistsError:
            pass
        info = parent.lstat()
        shared = info.st_mode & 0o002 or (
            info.st_mode & 0o020 and not private_group(info.st_gid)
        )
        if (
            not stat.S_ISDIR(info.st_mode)
            or info.st_uid not in (0, uid)
            or (shared and not info.st_mode & stat.S_ISVTX)
            or (parent == path.parent and (shared or info.st_uid != uid))
        ):
            raise PermissionError(f"Unsafe ledger directory: {parent}")

    for suffix in ("", "-journal", "-wal", "-shm"):
        file = path.with_name(path.name + suffix)
        try:
            info = file.lstat()
        except FileNotFoundError:
            continue
        if (
            not stat.S_ISREG(info.st_mode)
            or info.st_nlink != 1
            or info.st_uid != uid
            or info.st_mode & 0o077
        ):
            raise PermissionError(f"Unsafe ledger file: {file}")


def encode(value: object) -> str:
    return json.dumps(value, allow_nan=False, separators=(",", ":"))


def live_call(db: sqlite3.Connection, key: str) -> dict | None:
    from reports import _valid

    record = db.execute("SELECT payload FROM calls WHERE id=?", (key,)).fetchone()
    if record is None:
        return None
    row = json.loads(record[0])
    return row if _valid(row) else None


def preferred(row: dict, previous: dict | None) -> bool:
    # First valid snapshot wins, except when the same source supplies tokens.
    return previous is None or (
        bool(previous.get("missingTokens")) and not row.get("missingTokens")
    )


def append(db: sqlite3.Connection, rows: list, config: dict) -> dict:
    from pricing import price
    from reports import _valid

    inserted = skipped = 0
    with db:
        db.execute("BEGIN IMMEDIATE")
        for row in rows:
            if not _valid(row):
                skipped += 1
                continue
            if not preferred(row, live_call(db, row["id"])):
                continue
            snapshot = {**row, **price(db, row, config)}
            if not _valid(snapshot):
                skipped += 1
                continue
            db.execute(
                "INSERT INTO calls(id, at, payload) VALUES(?, ?, ?) "
                "ON CONFLICT(id) DO UPDATE SET at=excluded.at, payload=excluded.payload",
                (row["id"], row["at"], encode(snapshot)),
            )
            inserted += 1
    return {"inserted": inserted, "skipped": skipped}


def read_calls(db: sqlite3.Connection, legacy: list, filters: dict) -> list:
    from reports import _valid

    start = filters.get("from")
    stop = filters.get("until")
    clauses, params = [], []
    if start is not None:
        clauses.append("at >= ?")
        params.append(start)
    if stop is not None:
        clauses.append("at < ?")
        params.append(stop)
    where = " WHERE " + " AND ".join(clauses) if clauses else ""
    with db:
        db.execute("BEGIN")
        result = [
            json.loads(payload)
            for (payload,) in db.execute(
                "SELECT payload FROM calls" + where + " ORDER BY at", params
            )
        ]
        history: dict[str, dict] = {}
        rejected = []
        for row in legacy:
            if not _valid(row):
                rejected.append(row)
            elif preferred(row, history.get(row["id"])):
                history[row["id"]] = row
        for row in history.values():
            if (start is not None and row["at"] < start) or (
                stop is not None and row["at"] >= stop
            ):
                continue
            # A live record outside the window still supersedes its legacy copy.
            if live_call(db, row["id"]) is None:
                result.append({"estimatedUSD": None, **row, "legacy": True})
    if legacy:
        result.sort(key=lambda row: row["at"])
    # reports._selected counts invalid rows before deduplication and filtering.
    result.extend(rejected)
    return result


def dispatch(db: sqlite3.Connection, request: dict) -> dict | str:
    db.execute("PRAGMA trusted_schema=OFF")
    db.execute(
        "CREATE TABLE IF NOT EXISTS calls("
        "id TEXT PRIMARY KEY NOT NULL, at INTEGER NOT NULL, payload TEXT NOT NULL)"
    )
    db.execute("CREATE INDEX IF NOT EXISTS calls_at ON calls(at)")
    action = request["action"]
    config = request.get("config", {})
    if action == "prepare":
        from pricing import prepare

        # No outer write transaction while the catalog may be fetched.
        with db:
            return prepare(db, request["model"], request.get("catalog", {}), config)
    if action == "append":
        return append(db, request["rows"], config)
    if action == "monitor":
        from reports import _valid

        wanted = set(request["sessions"])
        rows = read_calls(db, request["rows"], {"from": request["from"]})
        return {"calls": [row for row in rows if _valid(row) and row.get("sessionID") in wanted]}
    if action == "report":
        from reports import report

        filters = request.get("filter", {})
        rows = read_calls(db, request.get("rows", []), filters)
        return report(
            rows, filters, request.get("parents", {}), request.get("format", "summary")
        )
    raise ValueError("Unknown ledger action")


if __name__ == "__main__":
    os.umask(0o077)
    sys.dont_write_bytecode = True
    # -I excludes even the installed script directory, so add only that directory.
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    path = Path(sys.argv[1])
    request = json.load(sys.stdin)
    secure_path(path)
    with closing(sqlite3.connect(path, timeout=15)) as db:
        result = dispatch(db, request)
    sys.stdout.write(result if isinstance(result, str) else encode(result))
