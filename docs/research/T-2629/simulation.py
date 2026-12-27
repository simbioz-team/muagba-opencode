#!/usr/bin/env python3
"""Executable design sketch. No OpenCode, Git, model, or Narta side effects."""

import json
from dataclasses import asdict, dataclass, field


LIVE = {"reserved", "sending", "unknown", "running"}


@dataclass
class Step:
    role: str
    revision: str
    needs: list[str] = field(default_factory=list)
    paths: list[str] = field(default_factory=list)
    limit: int = 2
    criteria: list[str] = field(default_factory=list)


@dataclass
class Attempt:
    step: str
    actor: str
    quote: int
    revision: str
    inputs: dict[str, str]
    state: str = "reserved"
    actual: int | None = None


@dataclass
class Run:
    steps: dict[str, Step]
    budget: int
    workers: int = 2
    attempts: dict[str, Attempt] = field(default_factory=dict)
    proofs: dict[str, dict] = field(default_factory=dict)
    events: list = field(default_factory=list)
    mode: str = "open"

    def __post_init__(self):
        visiting, visited = set(), set()

        def walk(name):
            if name in visiting or name not in self.steps:
                raise ValueError(f"Cycle or missing dependency: {name}")
            if name in visited:
                return
            visiting.add(name)
            for parent in self.steps[name].needs:
                walk(parent)
            visiting.remove(name)
            visited.add(name)

        for name in self.steps:
            walk(name)

    def checkpoint(self):
        return json.dumps(asdict(self))

    @classmethod
    def reload(cls, text):
        data = json.loads(text)
        data["steps"] = {name: Step(**item) for name, item in data["steps"].items()}
        data["attempts"] = {name: Attempt(**item) for name, item in data["attempts"].items()}
        return cls(**data)

    def record(self, action, *arguments):
        self.events.append([action, *arguments])

    def valid(self, name):
        step = self.steps[name]
        proof = self.proofs.get(name)
        return bool(
            proof and proof["revision"] == step.revision
            and all(self.valid(parent) for parent in step.needs)
            and proof["inputs"] == self.inputs(name)
        )

    def inputs(self, name):
        return {parent: self.proofs[parent]["attempt"] for parent in self.steps[name].needs}

    def reserve(self, name, actor, quote):
        step = self.steps[name]
        active = [a for a in self.attempts.values() if a.state in LIVE]
        past = [a for a in self.attempts.values() if a.step == name]
        if self.mode != "open" or any(a.actual is not None and a.actual > a.quote
                                      for a in self.attempts.values()):
            return "paused-or-overrun"
        if self.valid(name) or not all(self.valid(parent) for parent in step.needs):
            return "not-ready"
        if any(a.step == name for a in active):
            return "already-live"
        if len(past) >= step.limit:
            return "retry-limit"
        if len(active) >= self.workers:
            return "worker-limit"
        if step.paths and any(self.overlap(step.paths, self.steps[a.step].paths)
                              for a in active):
            return "write-conflict"
        if not self.independent(name, actor):
            return "not-independent"
        exposure = sum(a.actual or 0 for a in self.attempts.values())
        exposure += sum(a.quote for a in active)
        if quote is None or quote <= 0 or exposure + quote > self.budget:
            return "budget"
        key = f"{name}:{len(past) + 1}"
        self.attempts[key] = Attempt(name, actor, quote, step.revision, self.inputs(name))
        self.record("reserve", key, name, actor, quote)
        return key

    @staticmethod
    def overlap(left, right):
        return any(a == b or a.startswith(b + "/") or b.startswith(a + "/")
                   for a in left for b in right)

    def independent(self, name, actor):
        step = self.steps[name]
        roles = {"review": {"write", "integrate"},
                 "acceptance": {"write", "integrate", "review"}}.get(step.role, set())
        if roles:
            return not any(p["actor"] == actor and p["role"] in roles
                           for p in self.proofs.values())
        return True

    def send(self, key):
        attempt = self.attempts[key]
        if self.mode != "open" or attempt.state != "reserved":
            return False
        attempt.state = "sending"
        self.record("send", key)
        return True

    def reconcile(self, key, observation):
        if observation not in {"rejected", "seen", "unavailable"}:
            raise ValueError(observation)
        attempt = self.attempts[key]
        if attempt.state not in {"sending", "unknown"}:
            return
        attempt.state = {"rejected": "failed", "seen": "running",
                         "unavailable": "unknown"}[observation]
        self.record("observe", key, observation)

    def abandon_unsent(self, key):
        attempt = self.attempts[key]
        if attempt.state != "reserved":
            return False
        attempt.state = "failed"
        self.record("abandon-unsent", key)
        return True

    def settle(self, key, actual, *, revision=None, gate=False, evidence=None):
        attempt = self.attempts[key]
        if attempt.actual is not None or attempt.state != "running":
            return False
        if actual < 0:
            raise ValueError("negative charge")
        name = attempt.step
        step = self.steps[name]
        attempt.actual = actual
        valid = (
            gate and revision == step.revision == attempt.revision
            and all(self.valid(p) for p in step.needs)
            and attempt.inputs == self.inputs(name)
        )
        artifact_roles = {"review": {"integrate"}, "acceptance": {"review"}}.get(step.role, set())
        required = [p for p in step.needs if self.steps[p].role in artifact_roles]
        valid = valid and all(self.proofs[parent]["revision"] == revision for parent in required)
        if step.role == "acceptance":
            valid = valid and bool(required) and bool(step.criteria) and all(
                (evidence or {}).get(criterion) == "pass" for criterion in step.criteria
            )
        if valid and not self.independent(name, attempt.actor):
            valid = False
        attempt.state = "passed" if valid else "failed"
        if valid:
            self.proofs[name] = {
                "attempt": key, "revision": revision, "inputs": attempt.inputs,
                "role": step.role, "actor": attempt.actor,
            }
        self.record("settle", key, actual, revision, valid)
        return valid

    def replace_revision(self, names, revision):
        for name in names:
            self.steps[name].revision = revision
            self.proofs.pop(name, None)
        self.record("replace-revision", list(names), revision)

    def control(self, mode):
        if mode not in {"open", "paused", "stopped"}:
            raise ValueError(mode)
        if self.mode == "stopped" and mode != "stopped":
            raise ValueError("stopped run requires explicit new assignment")
        self.mode = mode
        self.record("control", mode)

    def ready_to_report(self):
        return (bool(self.steps) and self.mode == "open" and all(self.valid(name) for name in self.steps)
                and not any(a.state in LIVE for a in self.attempts.values()))
