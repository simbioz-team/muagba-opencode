import random
import unittest

from simulation import Run, Step


def plan(budget=60):
    return Run({
        "facts": Step("research", "base"),
        "code-a": Step("write", "a", ["facts"], ["src/a"]),
        "code-b": Step("write", "b", ["facts"], ["src/b"]),
        "integrate": Step("integrate", "candidate", ["code-a", "code-b"], ["integration"]),
        "review": Step("review", "candidate", ["integrate"]),
        "accept": Step("acceptance", "candidate", ["review"], criteria=["case01", "case02"]),
    }, budget)


def launch(run, name, actor, quote=5):
    key = run.reserve(name, actor, quote)
    if key not in run.attempts or not run.send(key):
        raise AssertionError(f"{name}: {key}")
    run.reconcile(key, "seen")
    return key


def succeed(run, name, actor, quote=5, actual=4, evidence=None):
    key = launch(run, name, actor, quote)
    return run.settle(key, actual, revision=run.steps[name].revision, gate=True, evidence=evidence)


PASS = {"case01": "pass", "case02": "pass"}


class Simulation(unittest.TestCase):
    def test_normal_path_dependencies_parallelism_and_acceptance(self):
        run = plan()
        self.assertEqual(run.reserve("integrate", "integrator", 5), "not-ready")
        self.assertTrue(succeed(run, "facts", "researcher"))
        first = launch(run, "code-a", "writer-a")
        second = launch(run, "code-b", "writer-b")
        for key in (first, second):
            step = run.steps[run.attempts[key].step]
            self.assertTrue(run.settle(key, 4, revision=step.revision, gate=True))
        self.assertTrue(succeed(run, "integrate", "integrator"))
        self.assertFalse(run.ready_to_report())
        self.assertEqual(run.reserve("review", "writer-a", 5), "not-independent")
        self.assertTrue(succeed(run, "review", "reviewer"))
        self.assertEqual(run.reserve("accept", "reviewer", 5), "not-independent")
        self.assertFalse(succeed(run, "accept", "tester", evidence={"case01": "pass"}))
        self.assertTrue(succeed(run, "accept", "tester", evidence=PASS))
        self.assertTrue(run.ready_to_report())

    def test_worker_limit_and_overlapping_write_paths(self):
        run = Run({
            "directory": Step("write", "a", paths=["src/server"]),
            "child": Step("write", "b", paths=["src/server/api.ts"]),
            "prefix-only": Step("write", "c", paths=["src/server2"]),
            "other": Step("write", "d", paths=["docs"]),
        }, 30)
        launch(run, "directory", "a")
        self.assertEqual(run.reserve("child", "b", 5), "write-conflict")
        launch(run, "prefix-only", "c")
        self.assertEqual(run.reserve("other", "d", 5), "worker-limit")

    def test_timeout_unknown_holds_id_slot_and_budget_after_restart(self):
        run = Run({"a": Step("write", "a"), "b": Step("research", "b")}, 10)
        key = run.reserve("a", "writer", 8)
        self.assertTrue(run.send(key))
        run = Run.reload(run.checkpoint())
        run.reconcile(key, "unavailable")
        self.assertFalse(run.send(key))
        self.assertEqual(run.reserve("a", "writer", 8), "already-live")
        self.assertEqual(run.reserve("b", "researcher", 3), "budget")
        run.reconcile(key, "unavailable")
        run = Run.reload(run.checkpoint())
        run.reconcile(key, "seen")
        self.assertTrue(run.settle(key, 6, revision="a", gate=True))
        self.assertFalse(run.settle(key, 6, revision="a", gate=True))
        self.assertEqual(run.reserve("b", "researcher", 4), "b:1")
        self.assertEqual(sum(event == ["send", key] for event in run.events), 1)

    def test_definitive_rejection_and_failed_gate_limit_retries(self):
        run = Run({"a": Step("write", "a")}, 9)
        first = run.reserve("a", "writer", 5)
        run.send(first)
        run.reconcile(first, "rejected")
        second = launch(run, "a", "writer")
        self.assertNotEqual(first, second)
        self.assertFalse(run.settle(second, 4, revision="a", gate=False))
        self.assertEqual(run.reserve("a", "writer", 5), "retry-limit")
        self.assertFalse(run.ready_to_report())

    def test_crash_before_send_releases_only_proven_unsent_reservation(self):
        run = Run({"a": Step("write", "a"), "b": Step("research", "b")}, 10)
        unsent = run.reserve("a", "writer", 8)
        run = Run.reload(run.checkpoint())
        self.assertTrue(run.abandon_unsent(unsent))
        sent = run.reserve("a", "writer", 8)
        self.assertTrue(run.send(sent))
        run = Run.reload(run.checkpoint())
        self.assertFalse(run.abandon_unsent(sent))
        self.assertEqual(run.reserve("b", "researcher", 3), "budget")

    def test_running_review_pinned_to_dependency_evidence(self):
        run = Run({
            "write": Step("write", "a"),
            "review": Step("review", "candidate", ["write"]),
        }, 40)
        self.assertTrue(succeed(run, "write", "writer"))
        first = launch(run, "review", "reviewer")
        run.replace_revision(["write"], "b")
        self.assertTrue(succeed(run, "write", "writer"))
        self.assertFalse(run.settle(first, 4, revision="candidate", gate=True))
        self.assertTrue(succeed(run, "review", "reviewer"))

    def test_revision_change_invalidates_review_and_acceptance(self):
        run = plan()
        for name, actor in (("facts", "r"), ("code-a", "a"), ("code-b", "b"),
                            ("integrate", "i"), ("review", "v"), ("accept", "t")):
            self.assertTrue(succeed(run, name, actor, evidence=PASS))
        run.replace_revision(["integrate", "review", "accept"], "candidate-2")
        self.assertFalse(run.ready_to_report())
        self.assertEqual(run.reserve("accept", "t", 5), "not-ready")

    def test_acceptance_rejects_another_revision_even_if_criteria_pass(self):
        run = Run({
            "review": Step("review", "candidate-a"),
            "accept": Step("acceptance", "candidate-b", ["review"], criteria=["case01"]),
        }, 20)
        self.assertTrue(succeed(run, "review", "reviewer"))
        self.assertFalse(succeed(run, "accept", "tester", evidence=PASS))

    def test_unknown_price_duplicate_charge_and_budget_overrun(self):
        run = Run({"a": Step("research", "a"), "b": Step("research", "b")}, 10)
        self.assertEqual(run.reserve("a", "r", None), "budget")
        first = launch(run, "a", "r", quote=5)
        self.assertTrue(run.settle(first, 6, revision="a", gate=True))
        self.assertFalse(run.settle(first, 6, revision="a", gate=True))
        self.assertEqual(run.reserve("b", "s", 1), "paused-or-overrun")
        self.assertEqual(run.attempts[first].actual, 6)

    def test_pause_resume_and_stop_block_launches(self):
        run = Run({"a": Step("research", "a"), "b": Step("research", "b")}, 20)
        key = run.reserve("a", "r", 5)
        run.control("paused")
        self.assertFalse(run.send(key))
        self.assertEqual(run.reserve("b", "s", 5), "paused-or-overrun")
        run.control("open")
        self.assertTrue(run.send(key))
        run.control("stopped")
        run.reconcile(key, "seen")
        self.assertTrue(run.settle(key, 4, revision="a", gate=True))
        self.assertFalse(run.ready_to_report())
        with self.assertRaises(ValueError):
            run.control("open")

    def test_cycle_missing_dependency_and_false_report(self):
        with self.assertRaises(ValueError):
            Run({"a": Step("write", "a", ["b"]), "b": Step("write", "b", ["a"])}, 20)
        with self.assertRaises(ValueError):
            Run({"a": Step("write", "a", ["missing"])}, 20)
        self.assertFalse(plan().ready_to_report())

    def test_replay_under_200_seeded_event_sequences(self):
        for seed in range(200):
            rng = random.Random(seed)
            run = Run({s: Step("research", s, limit=3) for s in "abc"}, 16)
            external_deliveries = set()
            measured_charges = {}
            for _ in range(30):
                name = rng.choice("abc")
                key = run.reserve(name, name, rng.randint(1, 6))
                if key in run.attempts and run.send(key):
                    self.assertNotIn(key, external_deliveries)
                    external_deliveries.add(key)
                    run = Run.reload(run.checkpoint())
                    observation = rng.choice(["unavailable", "seen", "rejected"])
                    run.reconcile(key, observation)
                    if observation == "unavailable":
                        run = Run.reload(run.checkpoint())
                        self.assertFalse(run.send(key))
                        run.reconcile(key, rng.choice(["seen", "rejected"]))
                    if run.attempts[key].state == "running":
                        charge = rng.randrange(run.attempts[key].quote + 1)
                        measured_charges[key] = charge
                        run.settle(key, charge, revision=name, gate=rng.choice([True, False]))
                        self.assertFalse(run.settle(key, charge, revision=name, gate=True))
                self.assertEqual({k: a.actual for k, a in run.attempts.items() if a.actual is not None},
                                 measured_charges)
                self.assertLessEqual(len([a for a in run.attempts.values() if
                                          a.state in {"reserved", "sending", "unknown", "running"}]),
                                     run.workers)
                self.assertLessEqual(sum(measured_charges.values()), run.budget)


if __name__ == "__main__":
    unittest.main()
