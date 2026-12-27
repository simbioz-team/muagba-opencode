"""Contract model: an intercepted request, not a real OpenCode hook."""
import json
import unittest


def admit(state, tool, op, child=None, *, location="A", ready=True, authorized=True):
    if not state["managed"]:
        return "unchanged"
    if not authorized or location != state["location"] or not ready:
        return "blocked"
    if tool != "run":
        return "use run"
    if op in state["sent"]:
        return "reconcile"
    if child is not None and child != state.get("child"):
        return "wrong child"
    if child is None and state.get("child"):
        return "existing step"
    if state.get("pending"):
        return "reconcile"
    state["sent"].append(op)
    state["pending"] = op
    return "continue" if child else "start"


class Entry(unittest.TestCase):
    def setUp(self):
        self.s = dict(managed=True, location="A", sent=[])

    def test_before_plan(self):
        for tool in ("subagent", "dispatch", "code:dispatch", "code:session.create"):
            self.assertEqual(admit(self.s, tool, "1"), "use run")
        self.assertEqual(self.s["sent"], [])
        self.assertEqual(admit(self.s, "run", "1"), "start")

    def test_missing_route_or_permission(self):
        for opts in (dict(ready=False), dict(authorized=False)):
            for tool in ("subagent", "run"):
                self.assertEqual(admit(self.s, tool, "1", **opts), "blocked")
        self.assertFalse(self.s["sent"])

    def test_no_project_policy(self):
        self.s["managed"] = False
        self.assertEqual(admit(self.s, "subagent", "1", ready=False), "unchanged")

    def test_restart_and_move(self):
        self.assertEqual(admit(self.s, "run", "1"), "start")
        s = json.loads(json.dumps(self.s))
        for tool in ("subagent", "run"):
            self.assertEqual(admit(s, tool, "2", location="B"), "blocked")
        for op in ("1", "2"):
            self.assertEqual(admit(s, "run", op), "reconcile")
        self.assertEqual(s["sent"], ["1"])

    def test_followup(self):
        self.assertEqual(admit(self.s, "run", "1"), "start")
        self.s.update(child="owned", pending=None)
        self.assertEqual(admit(self.s, "run", "2", "foreign"), "wrong child")
        self.assertEqual(admit(self.s, "run", "2"), "existing step")
        self.assertEqual(admit(self.s, "run", "2", "owned"), "continue")
        self.assertEqual(admit(self.s, "run", "2", "owned"), "reconcile")
        self.assertEqual(self.s["sent"], ["1", "2"])
