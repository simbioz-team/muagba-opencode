import itertools,json,unittest
from pathlib import Path
from recovery.correlate import match


class Control:
    """Atomic transitions in the model only. One example assignment."""
    def __init__(self):
        self.owner="A"
        self.epoch=1
        self.paused=False
        self.phase="free"

    def apply(self,token,op):
        if token!=(self.owner,self.epoch):return False
        if op in ("pause","resume","A","B"):
            if op in ("A","B"):self.owner=op
            else:self.paused=op=="pause"
            self.epoch+=1
            if self.phase=="reserved":self.phase="free"
            return True
        if self.paused:return False
        if op=="reserve" and self.phase=="free":self.phase="reserved"
        elif op=="send" and self.phase=="reserved":self.phase="uncertain"
        else:return False
        return True


class TestControl(unittest.TestCase):
    def test_return(self):
        c=Control()
        self.assertTrue(c.apply(("A",1),"B"))
        self.assertTrue(c.apply(("B",2),"A"))
        self.assertFalse(c.apply(("A",1),"reserve"))
        self.assertTrue(c.apply(("A",3),"reserve"))

    def test_pause_resume(self):
        c=Control()
        self.assertTrue(c.apply(("A",1),"reserve"))
        self.assertTrue(c.apply(("A",1),"pause"))
        self.assertTrue(c.apply(("A",2),"resume"))
        self.assertFalse(c.apply(("A",1),"send"))
        self.assertTrue(c.apply(("A",3),"reserve"))

    def test_orders(self):
        for ops in itertools.permutations(["reserve","send","pause","B"]):
            c=Control()
            sent=False
            for op in ops:
                before=c.epoch
                ok=c.apply(("A",1),op)
                if before>1:self.assertFalse(ok)
                if ok and op=="send":sent=True
            if sent:
                self.assertEqual(c.phase,"uncertain")
                self.assertFalse(c.apply((c.owner,c.epoch),"reserve"))
            else:self.assertEqual(c.phase,"free")


class TestHistory(unittest.TestCase):
    def load(self,name):
        return json.loads((Path(__file__).parent/"host-_41bnpt1"/(name+".json")).read_text())

    def test_real(self):
        for name in ("two-tools","queue","steer","post-compact"):
            rows=self.load(name)
            for r in rows:
                if r["type"]!="user":continue
                tag=r["metadata"]["dispatch"]
                result=match(rows,r["id"],tag)
                self.assertEqual(result,None if name=="steer" else "RESULT_LAB_"+tag)

    def test_invalid(self):
        r=self.load("two-tools")
        for rows in (r[:-1],r+r,r[:1]+[{"id":"other","type":"synthetic"}]+r[1:],
                     r[:-1]+[dict(r[-1],outcome="interrupted")]):
            self.assertIsNone(match(rows,r[0]["id"],"FLOW"))
        self.assertIsNone(match(r,r[0]["id"],"other"))
