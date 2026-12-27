"""Model of serialized admission and reconciliation for one assignment."""
import json
import unittest
from itertools import permutations


class Register:
    def __init__(self):
        self.rows = {}
        self.current = {}
        self.effects = []

    def send(self, job, attempt, session, mid, body):
        key = [job, attempt, session, body]
        if mid in self.rows:
            row = self.rows[mid]
            if row["key"] != key:
                raise ValueError("ID reused with different intent")
            return row["status"]
        for row in self.rows.values():
            j, a, s, _ = row["key"]
            if (j == job or s == session) and row["status"] in ("sent", "unknown", "stopping"):
                return "blocked"
            if j == job and attempt < a:
                return "stale"
        self.current[job] = mid
        self.rows[mid] = {"key":key, "status":"sent"}
        self.effects.append(mid)
        return "issued"

    def stop(self, mid, confirmed=False):
        r = self.rows[mid]
        if r["status"] in ("sent","unknown","stopping"):
            r["status"] = "cancelled" if confirmed else "stopping"

    def reconcile(self, mid, session, inputs, reply, succeeded):
        # inputs: exact user message IDs in the observed turn, not the entire history
        r = self.rows[mid]
        job, _, expected, _ = r["key"]
        if session != expected or self.current[job] != mid:
            return "stale"
        if r["status"] not in ("sent","unknown"):
            return "ignored"
        if inputs != [mid] or not reply or not succeeded:
            r["status"] = "unknown"
            return "unknown"
        r.update(status="observed", answer=reply)
        return "observed"


class Binding(unittest.TestCase):
    def setUp(self):
        self.r = Register()
        self.send = lambda a=1,m="m1",b="work":self.r.send("A",a,"child",m,b)
        self.send()

    def restart(self):
        saved = json.dumps(vars(self.r))
        self.r = Register()
        vars(self.r).update(json.loads(saved))

    def test_cancel_survives_restart(self):
        self.r.stop("m1")
        self.assertEqual(self.send(2,"m2"),"blocked")
        self.r.stop("m1",True)
        self.restart()
        self.assertEqual(self.send(),"cancelled")
        self.assertEqual(self.r.effects,["m1"])

    def test_changed_input(self):
        with self.assertRaises(ValueError):self.send(b="different")
        self.assertEqual(self.r.effects,["m1"])

    def test_combined(self):
        self.assertEqual(self.r.reconcile("m1","child",["m1","other"],"reply",True),"unknown")
        self.assertEqual(self.send(2,"m2"),"blocked")

    def test_crash(self):
        self.restart()
        self.assertEqual(self.r.reconcile("m1","child",["m1"],None,False),"unknown")
        self.assertEqual(self.send(),"unknown")
        self.assertEqual(self.send(2,"m2"),"blocked")
        self.assertEqual(self.r.effects,["m1"])

    def test_followup(self):
        self.assertEqual(self.r.reconcile("m1","child",["m1"],"first",True),"observed")
        self.assertEqual(self.send(1,"m2","clarify"),"issued")
        self.assertEqual(self.r.reconcile("m2","child",["m1"],"first",True),"unknown")
        self.assertEqual(self.r.reconcile("m2","child",["m2"],"second",True),"observed")

    def test_reordered_after_rebind(self):
        for seq in permutations(["late","foreign","valid","duplicate","restart"]):
            self.setUp()
            self.r.stop("m1",True)
            self.assertEqual(self.send(2,"m2"),"issued")
            for event in seq:
                if event=="restart":self.restart()
                elif event=="late":self.r.reconcile("m1","child",["m1"],"old",True)
                elif event=="foreign":self.r.reconcile("m2","other",["m2"],"wrong",True)
                else:self.r.reconcile("m2","child",["m2"],"new",True)
            self.assertEqual(self.r.rows["m1"]["status"],"cancelled")
            self.assertEqual(self.r.rows["m2"]["answer"],"new")
            self.assertEqual(self.r.effects,["m1","m2"])
