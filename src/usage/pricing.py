"""API-equivalent USD, independent of recorded cost and monthly subscriptions.

The caller owns the SQLite transaction. Only prepare() may contact models.dev.
Rates are USD per million tokens; a manual plan uses OpenCode's cost array
or free:true. Peak days are ISO weekdays of the interval's local start.
"""

import json
import math
import os
import re
import sqlite3
import sys
from copy import deepcopy
from datetime import datetime
from decimal import Decimal
from http.client import HTTPException, HTTPSConnection
from time import monotonic, time
from zoneinfo import ZoneInfo


_LIMIT = 16 << 20
_FIELDS = ("input", "output", "reasoning", "read", "write")


def _number(value):
    return type(value) in (int, float) and 0 <= value <= sys.float_info.max


def _rates(cost, remote=False):
    """Keep unknown cache prices null: zero usage does not require a rate."""
    if remote:
        if not isinstance(cost, dict) or not isinstance(cost.get("tiers", []), list):
            return None
        tiers = cost.get("tiers", [])
        if not tiers and "context_over_200k" in cost:
            tiers = [{**cost["context_over_200k"], "tier": {"size": 200000}}]
        cost = [cost, *tiers]
    if not isinstance(cost, list):
        return None
    result = {}
    for index, item in enumerate(cost):
        if not isinstance(item, dict):
            return None
        tier = item.get("tier")
        threshold = 0
        if tier is not None:
            if not isinstance(tier, dict) or tier.get("type", "context") != "context":
                return None
            threshold = tier.get("size")
            if type(threshold) is not int or threshold <= 0:
                return None
        if threshold in result or (remote and bool(index) != bool(threshold)):
            return None
        cache = item.get("cache", {})
        if not isinstance(cache, dict):
            return None
        rates = [item.get("input"), item.get("output"), item.get("reasoning", item.get("output"))]
        rates.extend(item.get("cache_" + k) if remote else cache.get(k) for k in ("read", "write"))
        if any(not _number(v) for v in rates[:3]) or any(v is not None and not _number(v) for v in rates):
            return None
        result[threshold] = rates
    if 0 not in result or not any(any(rates) for rates in result.values()):
        return None
    return sorted(result.items())


def _lookup(key):
    # Fixed origin and path; no proxy, credentials, redirects or model parameters.
    provider, _, name = key.partition("/")
    conn = HTTPSConnection("models.dev", timeout=5)
    deadline = monotonic() + 10
    try:
        conn.request("GET", "/api.json")
        response = conn.getresponse()
        if response.status != 200 or int(response.getheader("Content-Length") or 0) > _LIMIT:
            return None
        body = bytearray()
        while chunk := response.read1(65536):
            if monotonic() >= deadline or len(body) + len(chunk) > _LIMIT:
                return None
            body.extend(chunk)
        model = json.loads(body)[provider]["models"][name]
        if isinstance(model, dict) and model.get("id") == name:
            return _rates(model.get("cost"), remote=True)
    except (OSError, HTTPException, ValueError, KeyError, TypeError, RecursionError):
        return None
    finally:
        conn.close()


def _plan(model, config):
    key = model.partition("#")[0] if isinstance(model, str) else ""
    provider, _, name = key.partition("/")
    if not provider or not name:
        return "", {}
    plans = config.get("plans", {})
    plan = plans.get(key, {}) if isinstance(plans, dict) else {}
    return key, plan if isinstance(plan, dict) else {}


def _schema(db):
    db.execute("""CREATE TABLE IF NOT EXISTS usage_prices (
        version INTEGER PRIMARY KEY, model TEXT NOT NULL, source TEXT NOT NULL,
        checked REAL NOT NULL, rates TEXT NOT NULL)""")
    db.execute("""CREATE INDEX IF NOT EXISTS usage_prices_lookup
                  ON usage_prices(model, checked DESC, version DESC)""")


def _refresh(db, key, now, ttl):
    # Never commit caller-owned writes or hold their lock over a network call.
    if db.in_transaction or os.getenv("OPENCODE_DISABLE_MODELS_DEV", "").lower() in ("1", "true"):
        return None
    db.execute("""CREATE TABLE IF NOT EXISTS usage_price_misses (
        model TEXT PRIMARY KEY, checked REAL NOT NULL, expires REAL NOT NULL)""")
    miss = db.execute("SELECT checked,expires FROM usage_price_misses WHERE model=?", (key,)).fetchone()
    if miss and 0 <= now - miss[0] < ttl and now < miss[1]:
        return None
    rates = _lookup(key)
    if not rates:
        db.execute("""INSERT INTO usage_price_misses(model,checked,expires) VALUES (?,?,?)
                      ON CONFLICT(model) DO UPDATE SET checked=excluded.checked, expires=excluded.expires
                      WHERE excluded.checked >= usage_price_misses.checked""", (key, now, now + min(300, ttl)))
    elif miss:
        db.execute("DELETE FROM usage_price_misses WHERE model=? AND checked<=?", (key, now))
    return rates


def _valid_alias(value):
    return isinstance(value, str) and bool(re.fullmatch(r"[^/#\s]+/[^#\s]+", value))


def _resolve(db, key, plan, config, catalog=None, *, refresh=False):
    manual = "cost" in plan or plan.get("free", False) is not False
    alias = rates = None
    if key and not manual:
        alias = plan.get("apiModel")
        if alias is None and isinstance(catalog, dict):
            rates = _rates(catalog.get("cost"))
            if not rates:
                alias = catalog.get("apiModel")
        if alias is not None and not _valid_alias(alias):
            return None, None, None, None, "invalid"
    snapshot = _snapshot(db, alias or key, plan, config, manual, rates, refresh)
    return alias, *snapshot


def _snapshot(db, key, plan, config, manual, rates, refresh):
    _schema(db)
    now = time()
    cached = db.execute("""SELECT version, source, checked, rates FROM usage_prices
                           WHERE model=? AND (source='manual')=?
                           ORDER BY checked DESC, version DESC LIMIT 1""", (key, manual)).fetchone()
    source = "manual"
    if manual:
        if plan.get("free") is True and "cost" not in plan:
            rates = [(0, [0] * len(_FIELDS))]
        elif plan.get("free", False) is False:
            rates = _rates(plan.get("cost"))
        if not rates:
            return None, source, None, "invalid"
    elif key:
        source = "catalog"
        if rates and cached:
            # Compare with the last catalog, not a newer models.dev correction.
            previous = db.execute("""SELECT rates FROM usage_prices
                                     WHERE model=? AND source='catalog'
                                     ORDER BY checked DESC, version DESC LIMIT 1""", (key,)).fetchone()
            if previous and json.loads(previous[0]) == [list(pair) for pair in rates]:
                rates = None
        if not rates:
            days = config.get("maxAgeDays", 7)
            if not _number(days) or days <= 0:
                return None, None, None, "invalid"
            if cached and 0 <= now - cached[2] < days * 86400:
                return json.loads(cached[3]), cached[1], cached[0], "ok"
            source = "models.dev"
            if refresh:
                rates = _refresh(db, key, now, days * 86400)
            if not rates and cached:
                return None, cached[1], cached[0], "stale"
    if not rates:
        return None, None, None, "missing"
    payload = json.dumps(rates, separators=(",", ":"))
    if cached and cached[1] == source and cached[3] == payload:
        version = cached[0]
        if source == "models.dev":
            db.execute("UPDATE usage_prices SET checked=max(checked,?) WHERE version=?", (now, version))
    else:
        version = db.execute("""INSERT INTO usage_prices(model,source,checked,rates)
                                VALUES (?,?,?,?)""", (key, source, now, payload)).lastrowid
    return rates, source, version, "ok"


def prepare(db: sqlite3.Connection, model, catalog, config) -> dict:
    key, plan = _plan(model, config)
    alias, _, source, version, status = _resolve(db, key, plan, config, catalog, refresh=True)
    snapshot = {k: deepcopy(plan[k]) for k in ("peak", "subscription", "monthlyUSD", "free") if k in plan}
    return dict(priceSource=source, priceVersion=version, priceStatus=status,
                model=key, apiModel=alias, plan=snapshot)


def _pinned(db, key, prepared):
    missing = ({}, None, None, None, None, "missing")
    if not key or not isinstance(prepared, dict) or prepared.get("model") != key:
        return missing
    plan = prepared.get("plan")
    alias = prepared.get("apiModel")
    if not isinstance(plan, dict) or (alias is not None and not _valid_alias(alias)):
        return missing
    status = prepared.get("priceStatus")
    version = prepared.get("priceVersion")
    if status in ("invalid", "missing") and version is None:
        return plan, alias, None, prepared.get("priceSource"), None, status
    if status not in ("ok", "stale") or type(version) is not int or not 0 < version < 2**63:
        return missing
    _schema(db)
    record = db.execute("SELECT source,rates FROM usage_prices WHERE version=? AND model=?",
                        (version, alias or key)).fetchone()
    if not record or record[0] != prepared.get("priceSource") or (alias and record[0] == "manual"):
        return missing
    return plan, alias, json.loads(record[1]) if status == "ok" else None, record[0], version, status


def _peak(plan, started):
    if "peak" not in plan:
        return "na"
    window = plan["peak"]
    if not isinstance(window, dict) or not _number(started):
        return "unknown"
    try:
        local = datetime.fromtimestamp(started / 1000, ZoneInfo(window["timezone"]))
        start, end, days = window["start"], window["end"], window["days"]
        if not isinstance(days, list) or not days or any(type(d) is not int or not 1 <= d <= 7 for d in days):
            return "unknown"
        if start == end or not all(re.fullmatch(r"(?:[01][0-9]|2[0-3]):[0-5][0-9]", t) for t in (start, end)):
            return "unknown"
    except (ValueError, KeyError, TypeError, OverflowError, OSError):
        return "unknown"
    clock, day = local.strftime("%H:%M"), local.isoweekday()
    if start < end:
        active = start <= clock < end and day in days
    else:
        active = (clock >= start and day in days) or (clock < end and (day - 1 or 7) in days)
    return "yes" if active else "no"


def price(db: sqlite3.Connection, row, config) -> dict:
    historical = row.get("historical") is True
    if historical and row.get("estimateCurrent") is not True:
        return dict(estimatedUSD=None, priceStatus="historicalUnknown",
                    priceSource=None, priceVersion=None, apiModel=None, peak="unknown", peakMultiplier=None,
                    subscription=row.get("subscription"), monthlyUSD=row.get("monthlyUSD"))
    if "prepared" in row:
        key, _ = _plan(row.get("model"), {})
        plan, alias, rates, source, version, status = _pinned(db, key, row["prepared"])
    else:
        key, plan = _plan(row.get("model"), config)
        alias, rates, source, version, status = _resolve(db, key, plan, config)
    monthly = plan.get("monthlyUSD")
    peak = _peak(plan, row.get("started"))
    window = plan.get("peak")
    multiplier = window.get("multiplier", 1) if isinstance(window, dict) else 1
    if not _number(multiplier):
        multiplier, status = None, "invalid"
    elif peak == "unknown" and multiplier != 1:
        multiplier = None
        if rates:
            status = "incomplete"
    elif peak != "yes":
        multiplier = 1
    result = dict(estimatedUSD=None, peak=peak, peakMultiplier=multiplier, apiModel=alias,
                  priceSource=source, priceVersion=version, priceStatus=status,
                  subscription=plan.get("subscription", row.get("subscription")),
                  monthlyUSD=monthly if _number(monthly) else None)
    if not rates or multiplier is None:
        return result
    counts = [row.get(k) for k in _FIELDS]
    if row.get("missingTokens") or any(type(n) is not int or not 0 <= n < 2**63 for n in counts):
        return {**result, "priceStatus": "missingTokens"}
    context = row["input"] + row["read"] + row["write"]
    selected = next(values for size, values in reversed(rates) if not size or context > size)
    if not any(selected) and not (source == "manual" and plan.get("free") is True):
        return {**result, "priceStatus": "incomplete"}
    if any(n and rate is None for n, rate in zip(counts, selected)):
        return {**result, "priceStatus": "incomplete"}
    total = sum(n * Decimal(str(rate)) for n, rate in zip(counts, selected) if n)
    amount = float(total * Decimal(str(multiplier)) / Decimal(1000000))
    if not math.isfinite(amount):
        return {**result, "priceStatus": "invalid"}
    return {**result, "estimatedUSD": amount, "priceStatus": "currentEstimate" if historical else status}
