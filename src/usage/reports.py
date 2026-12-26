"""Aggregate per-call usage, never cumulative session counters or monthly fees."""

import csv
import io
import json
import re
from datetime import UTC, datetime


_TOKENS = ("input", "output", "reasoning", "read", "write")
_SCOPE = ("task", "assignment", "run")
_FIELDS = ("provider", "peak", "agent", "role", "nartaTask", "subscription",
           "sessionID", "source", "priceStatus", "priceSource", "priceVersion")
_DIMENSIONS = (*_SCOPE, *_FIELDS, "model", "variant", "day", "attempt", "step", "retry")
_COLUMNS = (*_SCOPE, "step", "attempt", "role", "requested", "sessionID", "id", "at",
            "source", "model", *_TOKENS, "cost", "estimatedUSD", "durationMs",
            "agent", "parentID", "contextWindow", "started", "failed", "missingTokens",
            "provider", "variant", "nartaTask", "subscription", "monthlyUSD", "peak",
            "priceSource", "priceVersion", "priceStatus", "peakMultiplier", "apiModel")

_COUNTS = (*_TOKENS, "attempt", "contextWindow", "started", "durationMs")
_AMOUNTS = ("cost", "estimatedUSD", "monthlyUSD", "peakMultiplier")
_FLAGS = ("failed", "missingTokens")
_TEXT = set(_COLUMNS) - {*_COUNTS, *_AMOUNTS, *_FLAGS, "at", "priceVersion"}


def _valid(row):
    if not isinstance(row, dict) or not row.get("id"):
        return False
    # Unix milliseconds must also be representable as a UTC date (through 9999).
    if type(row.get("at")) is not int or not 0 <= row["at"] < 253402300800000:
        return False
    if any(row.get(k) is not None and not isinstance(row[k], str) for k in _TEXT):
        return False
    for key in _COUNTS:
        value = row.get(key)
        if value is not None and (type(value) is not int or not 0 <= value < 2**63):
            return False
    for key in _AMOUNTS:
        value = row.get(key)
        if value is not None and (type(value) not in (int, float) or not 0 <= value < 2**63):
            return False
    if any(row.get(k) is not None and type(row[k]) is not bool for k in _FLAGS):
        return False
    version = row.get("priceVersion")
    return version is None or type(version) in (str, int)


def _legacy_fields(row):
    model, _, variant = (row.get("model") or "").partition("#")
    provider, slash, name = model.partition("/")
    fields = {}
    if not row.get("provider") and provider and slash and name:
        fields["provider"] = provider
    if not row.get("variant") and variant:
        fields["variant"] = variant
    if not row.get("nartaTask") and re.fullmatch(r"T-[0-9]+", row.get("task") or ""):
        fields["nartaTask"] = row["task"]
    return {**row, **fields} if fields else row


def _selected(rows, filters, stats):
    seen = set()
    start, end = filters.get("from"), filters.get("until")
    match = {k: v for k, v in filters.items() if k not in ("from", "until", "groupBy") and v}
    for row in rows:
        if not _valid(row):
            stats["skipped"] += 1
            continue
        if row["id"] in seen:
            continue
        seen.add(row["id"])
        if start is not None and row["at"] < start or end is not None and row["at"] >= end:
            continue
        row = _legacy_fields(row)
        model = (row.get("model") or "").partition("#")[0]
        if any(row.get(k) != v and not (k == "model" and model == v)
               for k, v in match.items()):
            continue
        yield row


def _totals() -> dict:
    return dict.fromkeys((*_TOKENS, "calls", "tokens", "tokensWithoutCache",
                          "retryEstimatedUSD", "compactionEstimatedUSD", "recordedUSD", "estimatedUSD",
                          "totalUSD", "unpriced", "withoutEstimate", "withoutPrice",
                          "mismatches", "durationMs", "compactions", "retries", "failed",
                          "missingTokens"), 0) | {"contextWindow": None}


def _add(total, row):
    total["calls"] += 1
    for field in _TOKENS:
        count = row.get(field) or 0
        total[field] += count
        total["tokens"] += count
        if field not in ("read", "write"):
            total["tokensWithoutCache"] += count
    recorded = max(0, row.get("cost") or 0)
    estimate = row.get("estimatedUSD")
    total["recordedUSD"] += recorded
    total["estimatedUSD"] += estimate or 0
    total["totalUSD"] += recorded or estimate or 0
    total["unpriced"] += not recorded
    total["withoutEstimate"] += estimate is None
    total["withoutPrice"] += not recorded and estimate is None
    if row.get("requested") and row.get("model") and row.get("source") == "assistant":
        total["mismatches"] += row["requested"] != row["model"]
    total["durationMs"] += row.get("durationMs") or 0
    if row.get("contextWindow") is not None:
        total["contextWindow"] = max(total["contextWindow"] or 0, row["contextWindow"])
    if row.get("source") == "compaction":
        total["compactions"] += 1
        total["compactionEstimatedUSD"] += estimate or 0
    if (row.get("attempt") or 0) > 1:
        total["retries"] += 1
        total["retryEstimatedUSD"] += estimate or 0
    for field in _FLAGS:
        total[field] += bool(row.get(field))


def _groups(row, parents, dimension):
    scope = tuple(row.get(k) for k in _SCOPE)
    model = row.get("model")
    for i, field in enumerate(_SCOPE, 1):
        yield field, scope[:i]
    yield "model", (model.split("#")[0] if model else None,)
    yield "variant", (model,)
    yield "attempt", (*scope, row.get("step"), row.get("attempt"))
    yield "retry", ((row.get("attempt") or 0) > 1,)
    yield "day", (datetime.fromtimestamp(row["at"] // 1000, UTC).date().isoformat(),)
    for field in _FIELDS:
        # High-cardinality session and pricing metadata are opt-in.
        if field == dimension or field not in ("sessionID", "priceSource", "priceVersion"):
            yield field, (row.get(field),)
    step = row.get("step")
    ancestors = set()
    while step:
        if step in ancestors:
            raise ValueError("Cyclic accounting hierarchy")
        ancestors.add(step)
        key = (*scope, step)
        yield "step", key
        step = parents.get(key)


def _csv(rows):
    def cell(value):
        text = "" if value is None else str(value)
        return "'" + text if text.lstrip().startswith(("=", "+", "-", "@")) else text

    output = io.StringIO(newline="")
    output.write(",".join(_COLUMNS))
    writer = csv.writer(output, quoting=csv.QUOTE_ALL, lineterminator="\n")
    output.write("\n")
    for row in rows:
        writer.writerow(cell(row.get(k)) for k in _COLUMNS)
    return output.getvalue().removesuffix("\n")


def report(rows: list[dict], filters: dict, parents: dict, format: str) -> dict | str:
    """Return one breakdown if requested, otherwise include legacy engine groups.

    contextWindow is the largest known capacity. retries counts calls made in
    repeated attempts. Only detail includes individual calls.
    """
    stats = {"skipped": 0}
    selected = _selected(rows, filters, stats)
    if format == "csv":
        return _csv(selected)
    dimension = filters.get("groupBy")
    if dimension and dimension not in _DIMENSIONS:
        raise ValueError(f"Unknown usage dimension: {dimension}")
    hierarchy = {tuple(json.loads(key)): parent for key, parent in parents.items()}
    total = _totals()
    groups: dict[tuple, dict] = {}
    plans: dict[tuple, dict] = {}
    calls = []
    for row in selected:
        if format == "detail":
            calls.append(row)
        _add(total, row)
        if row.get("subscription"):
            plan = (row.get("provider"), row["subscription"])
            if plan not in plans or plans[plan]["monthlyUSD"] is None:
                plans[plan] = dict(provider=plan[0], subscription=plan[1],
                                   monthlyUSD=row.get("monthlyUSD"))
        for field, key in _groups(row, hierarchy, dimension):
            if dimension and dimension != field:
                continue
            if (field, key) not in groups:
                groups[field, key] = dict(dimension=field, key=list(key), **_totals())
            _add(groups[field, key], row)
    for values in (total, *groups.values()):
        calls_count = values["calls"]
        values["coverage"] = ((calls_count - values["withoutEstimate"]) / calls_count
                              if calls_count else None)
    for group in groups.values():
        group["shareOfEstimatedUSD"] = (group["estimatedUSD"] / total["estimatedUSD"]
                                        if total["estimatedUSD"] and group["coverage"] else None)
        group["shareOfRecordedUSD"] = (group["recordedUSD"] / total["recordedUSD"]
                                       if total["recordedUSD"] and group["recordedUSD"] else None)
    result = dict(total=total, groups=list(groups.values()), subscriptions=list(plans.values()),
                  skipped=stats["skipped"])
    if format == "detail":
        result["calls"] = calls
    return result
