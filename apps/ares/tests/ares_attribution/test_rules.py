import ast
import copy
import itertools
import random
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

from ares_attribution import rules
from ares_attribution.contract import (AttributionPolicy, DecisionRef, Interruption, Method as M, OutcomePolicy,
                                       PolicyKind, Relationship as R)
from ares_attribution.rules import DEFAULT_POLICY, attribute_all, attribute_outcome
from ares_evidence.contracts import ContractError
from ares_outcomes.contracts import Outcome, OutcomeType as OT

ROOT = Path(__file__).resolve().parents[2]
T0 = datetime(2026, 10, 2, 12, 0, tzinfo=timezone.utc)
H = timedelta(hours=1)

# test policy with explicit windows for the types whose real window is UNKNOWN today
POLICY = AttributionPolicy({
    OT.CONTINUED: OutcomePolicy(PolicyKind.WINDOW, 3600, "test"),
    OT.DEPOSIT: OutcomePolicy(PolicyKind.WINDOW, 86400, "test"),
    OT.REGISTRATION: OutcomePolicy(PolicyKind.UNKNOWN, None, "test"),
    OT.DROPPED: OutcomePolicy(PolicyKind.DIRECT_ONLY, None, "test"),
})


def dec(did="pd_1", at=T0, chat=5, rc=None):
    return DecisionRef(did, chat, at, rc)


def out(oid="o1", at=T0 + timedelta(minutes=5), typ="CONTINUED", did=None, chat=5, conf=None):
    return Outcome(outcome_id=oid, decision_id=did, chat_id=chat, observed_at=at, outcome_type=typ, value=None,
                   confidence=conf, source="POSTBACK", metadata={})


def att(o, ds, **kw):
    kw.setdefault("policy", POLICY)
    return attribute_outcome(o, ds, **kw)


class DirectTests(unittest.TestCase):
    def test_direct_attribution(self):
        r = att(out(did="pd_1"), [dec()])
        self.assertEqual((r.relationship, r.method, r.decision_id, r.confidence.value, r.reason),
                         (R.ATTRIBUTED, M.DIRECT, "pd_1", "HIGH", "explicit_decision_id_verified"))
        self.assertEqual(r.decision_created_at, T0)
        self.assertIn("reply_boundary_unavailable", r.metadata["caveats"])

    def test_direct_ignores_window_and_works_for_unknown_window_types(self):
        far = out(at=T0 + 30 * 24 * H, did="pd_1")
        self.assertEqual(att(far, [dec()]).relationship, R.ATTRIBUTED)
        reg = out(typ="REGISTRATION", at=T0 + 100 * H, did="pd_1")                       # temporal window UNKNOWN, direct fine
        self.assertEqual(att(reg, [dec()]).method, M.DIRECT)
        self.assertEqual(attribute_outcome(out(typ="DROPPED", did="pd_1"), [dec()]).method, M.DIRECT)   # default policy

    def test_direct_mismatch_and_unknown_never_fall_back_to_temporal(self):
        d1, d2 = dec("pd_1"), dec("pd_2", at=T0 + timedelta(minutes=1))
        r = att(out(did="pd_zzz", at=T0 + timedelta(minutes=2)), [d1, d2])
        self.assertEqual((r.relationship, r.reason), (R.UNKNOWN, "explicit_decision_unknown"))
        r = att(out(did="pd_1", chat=6), [d1])
        self.assertEqual((r.relationship, r.reason), (R.INELIGIBLE, "explicit_decision_chat_mismatch"))
        # explicit id wins over a closer decision: the temporal candidate is not even considered
        r = att(out(did="pd_1", at=T0 + timedelta(minutes=10)), [d1, d2])
        self.assertEqual((r.relationship, r.decision_id), (R.ATTRIBUTED, "pd_1"))

    def test_direct_with_violated_time_is_not_corrected_or_attributed(self):
        for at, reason in ((T0 - timedelta(seconds=1), "observed_before_decision"), (T0, "observed_at_decision_time")):
            r = att(out(did="pd_1", at=at), [dec()])
            self.assertEqual((r.relationship, r.method, r.reason), (R.PRE_DECISION, M.NONE, reason))
            self.assertEqual(r.observed_at, at)                                          # timestamp untouched
            self.assertEqual(r.metadata["explicit_decision_id"], "pd_1")
        d = dec(rc=T0 + timedelta(seconds=30))
        r = att(out(did="pd_1", at=T0 + timedelta(seconds=10)), [d])
        self.assertEqual((r.relationship, r.reason), (R.INELIGIBLE, "before_reply_completed"))
        self.assertEqual(att(out(did="pd_1", at=T0 + timedelta(seconds=31)), [d]).relationship, R.ATTRIBUTED)


class PreDecisionAndBoundaryTests(unittest.TestCase):
    def test_pre_decision_even_in_same_chat(self):
        r = att(out(at=T0 - timedelta(seconds=1)), [dec()])
        self.assertEqual((r.relationship, r.method, r.confidence.value, r.reason, r.decision_id),
                         (R.PRE_DECISION, M.NONE, "NONE", "observed_before_decision", None))
        r = att(out(at=T0 - 10 * H), [dec()])
        self.assertEqual(r.relationship, R.PRE_DECISION)

    def test_exact_timestamp_boundary(self):
        r = att(out(at=T0), [dec()])
        self.assertEqual((r.relationship, r.reason), (R.PRE_DECISION, "observed_at_decision_time"))   # ties are not "after"
        r = att(out(at=T0 + timedelta(microseconds=1)), [dec()])
        self.assertEqual(r.relationship, R.ATTRIBUTED)

    def test_decision_in_other_chat_is_not_a_pre_decision_or_candidate(self):
        r = att(out(), [dec(chat=6)])
        self.assertEqual((r.relationship, r.reason), (R.NOT_ATTRIBUTED, "no_decision_in_chat"))
        r = att(out(), [])
        self.assertEqual((r.relationship, r.reason), (R.NOT_ATTRIBUTED, "no_decision_in_chat"))

    def test_outcome_between_decisions_uses_only_the_earlier_one(self):
        r = att(out(at=T0 + timedelta(minutes=5)), [dec("pd_1"), dec("pd_2", at=T0 + 20 * timedelta(minutes=1))])
        self.assertEqual((r.relationship, r.decision_id), (R.ATTRIBUTED, "pd_1"))      # D2 is later: simply not a candidate


class TemporalTests(unittest.TestCase):
    def test_temporal_attribution(self):
        r = att(out(), [dec()])
        self.assertEqual((r.relationship, r.method, r.confidence.value, r.reason, r.decision_id),
                         (R.ATTRIBUTED, M.TEMPORAL, "LOW", "temporal_unique_eligible_decision", "pd_1"))
        self.assertEqual((r.metadata["window_seconds"], r.metadata["elapsed_seconds"]), (3600, 300.0))

    def test_window_boundaries_inclusive_upper(self):
        self.assertEqual(att(out(at=T0 + H), [dec()]).relationship, R.ATTRIBUTED)
        r = att(out(at=T0 + H + timedelta(microseconds=1)), [dec()])
        self.assertEqual((r.relationship, r.reason), (R.NOT_ATTRIBUTED, "outside_window"))

    def test_outside_window(self):
        r = att(out(at=T0 + 5 * H), [dec()])
        self.assertEqual((r.relationship, r.method, r.decision_id), (R.NOT_ATTRIBUTED, M.NONE, None))
        self.assertEqual(r.metadata["window_seconds"], 3600)

    def test_windows_are_per_outcome_type_with_explicit_reasons(self):
        self.assertEqual(att(out(typ="DEPOSIT", at=T0 + 5 * H), [dec()]).relationship, R.ATTRIBUTED)     # 24h in test policy
        self.assertEqual(att(out(typ="CONTINUED", at=T0 + 5 * H), [dec()]).relationship, R.NOT_ATTRIBUTED)  # 1h
        for t, p in DEFAULT_POLICY.outcome_policies.items():
            self.assertTrue(p.reason.strip(), t)
        w = DEFAULT_POLICY.outcome_policies
        self.assertEqual(w[OT.CONTINUED].window_seconds, 12 * 3600)
        for t in (OT.REGISTRATION, OT.PAYMENT_ATTEMPT, OT.DEPOSIT):
            self.assertEqual((w[t].kind, w[t].window_seconds), (PolicyKind.UNKNOWN, None), t)   # no guessed window
        self.assertEqual(w[OT.DROPPED].kind, PolicyKind.DIRECT_ONLY)
        self.assertEqual(set(w), {OT.CONTINUED, OT.REGISTRATION, OT.PAYMENT_ATTEMPT, OT.DEPOSIT, OT.DROPPED})

    def test_unknown_window_gives_unknown_not_a_guess(self):
        for typ in ("REGISTRATION", "PAYMENT_ATTEMPT", "DEPOSIT"):
            r = attribute_outcome(out(typ=typ), [dec()])                                       # DEFAULT policy
            self.assertEqual((r.relationship, r.method, r.reason), (R.UNKNOWN, M.NONE, "window_unknown_for_outcome_type"), typ)

    def test_direct_only_and_unsupported_types_are_ineligible(self):
        r = attribute_outcome(out(typ="DROPPED"), [dec()])
        self.assertEqual((r.relationship, r.reason), (R.INELIGIBLE, "outcome_type_not_temporally_attributable"))
        for typ in ("PAYMENT_SUCCESS", "PAYMENT_FAILED", "HUMAN_HANDOFF", "UNKNOWN"):
            for did in (None, "pd_1"):
                r = attribute_outcome(out(typ=typ, did=did), [dec()])
                self.assertEqual((r.relationship, r.reason), (R.INELIGIBLE, "outcome_type_not_supported"), typ)

    def test_default_continued_window_is_12h(self):
        self.assertEqual(attribute_outcome(out(at=T0 + 12 * H), [dec()]).relationship, R.ATTRIBUTED)
        self.assertEqual(attribute_outcome(out(at=T0 + 12 * H + timedelta(seconds=1)), [dec()]).reason, "outside_window")

    def test_reply_boundary_when_known(self):
        d = dec(rc=T0 + timedelta(minutes=10))
        r = att(out(at=T0 + timedelta(minutes=5)), [d])
        self.assertEqual((r.relationship, r.reason), (R.INELIGIBLE, "before_reply_completed"))
        r = att(out(at=T0 + timedelta(minutes=11)), [d])
        self.assertEqual(r.relationship, R.ATTRIBUTED)
        self.assertNotIn("caveats", r.metadata)
        self.assertIn("caveats", att(out(), [dec()]).metadata)                                   # unknown boundary is flagged

    def test_explicit_correlation_blocks_temporal(self):
        # an outcome with an explicit (unverifiable) id is never attributed by time, even with a perfect candidate
        self.assertEqual(att(out(did="pd_x"), [dec()]).relationship, R.UNKNOWN)


class AmbiguityTests(unittest.TestCase):
    def test_multiple_eligible_decisions_is_ambiguous_no_winner(self):
        d1, d2 = dec("pd_1", at=T0), dec("pd_2", at=T0 + timedelta(minutes=2))
        r = att(out(at=T0 + timedelta(minutes=10)), [d2, d1])
        self.assertEqual((r.relationship, r.method, r.confidence.value, r.decision_id, r.decision_created_at),
                         (R.AMBIGUOUS, M.NONE, "NONE", None, None))
        self.assertEqual(list(r.metadata["candidate_decision_ids"]), ["pd_1", "pd_2"])

    def test_intervening_decision_d1_d2_outcome(self):
        d1, d2 = dec("pd_1", at=T0), dec("pd_2", at=T0 + timedelta(minutes=10))
        r = att(out(at=T0 + timedelta(minutes=20)), [d1, d2])
        self.assertEqual(r.relationship, R.AMBIGUOUS)                                          # D2 is NOT silently chosen
        self.assertNotEqual(r.decision_id, "pd_2")
        for names in itertools.permutations([d1, d2]):
            self.assertEqual(att(out(at=T0 + timedelta(minutes=20)), list(names)), r)
        r3 = att(out(at=T0 + timedelta(minutes=20)), [d1, d2, dec("pd_3", at=T0 + timedelta(minutes=15))])
        self.assertEqual(list(r3.metadata["candidate_decision_ids"]), ["pd_1", "pd_2", "pd_3"])

    def test_ambiguity_is_only_among_eligible_decisions(self):
        old = dec("pd_old", at=T0 - 10 * H)                                                    # outside the 1h window
        r = att(out(at=T0 + timedelta(minutes=5)), [old, dec("pd_1")])
        self.assertEqual((r.relationship, r.decision_id), (R.ATTRIBUTED, "pd_1"))
        other = dec("pd_other", chat=9)
        r = att(out(), [other, dec("pd_1")])
        self.assertEqual(r.decision_id, "pd_1")

    def test_no_nearest_latest_or_score_wins_anywhere(self):
        tree = ast.parse((ROOT / "ares_attribution" / "rules.py").read_text(encoding="utf-8"))
        calls = {n.func.id for n in ast.walk(tree) if isinstance(n, ast.Call) and isinstance(n.func, ast.Name)}
        self.assertFalse(calls & {"max", "min"})                                                # no argmax/argmin selection
        idents = {n.id for n in ast.walk(tree) if isinstance(n, ast.Name)} | {n.attr for n in ast.walk(tree) if isinstance(n, ast.Attribute)}
        for w in idents:
            for banned in ("nearest", "latest", "score", "winner", "best"):
                self.assertNotIn(banned, w.lower(), w)

    def test_interruptions_remove_superseded_decisions(self):
        d1 = dec("pd_1")
        fu = Interruption("FOLLOWUP", 5, T0 + timedelta(minutes=30))
        r = att(out(at=T0 + timedelta(minutes=40)), [d1], interruptions=[fu])
        self.assertEqual((r.relationship, r.reason, list(r.metadata["interrupted_by"])),
                         (R.NOT_ATTRIBUTED, "decision_interrupted", ["FOLLOWUP"]))
        self.assertEqual(att(out(at=T0 + timedelta(minutes=20)), [d1], interruptions=[fu]).relationship, R.ATTRIBUTED)  # before it
        # other chat / outside the interval / at the very outcome time do not interrupt
        for it in (Interruption("FOLLOWUP", 9, T0 + timedelta(minutes=30)), Interruption("FIXED_TRIGGER", 5, T0 - H),
                   Interruption("INSULT_BLOCK", 5, T0 + timedelta(minutes=40)), Interruption("FOLLOWUP", 5, T0)):
            self.assertEqual(att(out(at=T0 + timedelta(minutes=40)), [d1], interruptions=[it]).relationship, R.ATTRIBUTED, it)
        # an interrupted decision stops competing: the other one becomes the unique candidate
        d2 = dec("pd_2", at=T0 + timedelta(minutes=35))
        r = att(out(at=T0 + timedelta(minutes=40)), [d1, d2], interruptions=[fu])
        self.assertEqual((r.relationship, r.decision_id), (R.ATTRIBUTED, "pd_2"))


class TimezoneAndInputTests(unittest.TestCase):
    def test_naive_and_mismatched_inputs_are_explicit_errors(self):
        class Naive:
            decision_id, chat_id, created_at = "pd_1", 5, datetime(2026, 10, 2, 12, 0)
        with self.assertRaises(ContractError):
            att(out(), [Naive()])
        with self.assertRaises(ContractError):
            att(out(), [{"decision_id": "pd_1", "chat_id": 5, "created_at": "2026-10-02T12:00:00"}])
        with self.assertRaises(ContractError):
            att(out(), [dec()], interruptions=[{"kind": "FOLLOWUP", "chat_id": 5, "observed_at": datetime(2026, 1, 1)}])
        for bad in (None, {"outcome_id": "x"}, "o"):
            with self.assertRaises(ContractError):
                attribute_outcome(bad, [dec()])
        with self.assertRaises(ContractError):
            att(out(), [dec("pd_1"), dec("pd_1", at=T0 + timedelta(seconds=1))])             # conflicting duplicate
        with self.assertRaises(ContractError):
            attribute_outcome(out(), [dec()], policy={"CONTINUED": 1})

    def test_aware_offsets_compare_as_instants(self):
        plus2 = timezone(timedelta(hours=2))
        d = dec(at=datetime(2026, 10, 2, 14, 0, tzinfo=plus2))                                # == T0
        self.assertEqual(att(out(at=T0), [d]).reason, "observed_at_decision_time")
        o = out(at=datetime(2026, 10, 2, 14, 5, tzinfo=plus2))
        self.assertEqual(att(o, [dec()]).relationship, R.ATTRIBUTED)

    def test_no_mutation_of_inputs(self):
        o, ds = out(did=None, conf=0.4), [dec("pd_1"), dec("pd_2", at=T0 + timedelta(minutes=1))]
        before = (copy.deepcopy(o.to_dict()), list(ds))
        att(o, ds)
        att(out(did="pd_1"), ds)
        self.assertEqual((o.to_dict(), ds), before)
        self.assertIsNone(o.decision_id)                                                        # attribution never sets it
        self.assertEqual(o.confidence, 0.4)                                                     # source confidence untouched


class DeterminismTests(unittest.TestCase):
    def test_permutations_of_all_inputs(self):
        outs = [out("a", at=T0 + timedelta(minutes=5)), out("b", at=T0 + timedelta(minutes=50), typ="DEPOSIT"),
                out("c", at=T0 - H), out("d", at=T0 + timedelta(minutes=5), did="pd_1"), out("e", typ="DROPPED"),
                out("f", at=T0 + 3 * H), out("g", at=T0 + timedelta(minutes=25)),
                out("a", at=T0 + timedelta(minutes=5))]                                      # includes an exact duplicate
        ds = [dec("pd_1"), dec("pd_2", at=T0 + timedelta(minutes=20)), dec("pd_3", chat=9)]
        its = [Interruption("FOLLOWUP", 5, T0 + timedelta(minutes=30)), Interruption("FIXED_TRIGGER", 5, T0 + 4 * H)]
        base = attribute_all(outs, ds, interruptions=its, policy=POLICY)
        self.assertEqual(len(base), 7)                                                         # duplicate collapsed
        rnd = random.Random(11)
        for _ in range(30):
            o2, d2, i2 = outs[:], ds[:], its[:]
            rnd.shuffle(o2), rnd.shuffle(d2), rnd.shuffle(i2)
            self.assertEqual(attribute_all(o2, d2, interruptions=i2, policy=POLICY), base)
        self.assertEqual(attribute_all(iter(outs), iter(ds), interruptions=iter(its), policy=POLICY), base)
        order = [(r.observed_at, r.outcome_id) for r in base]
        self.assertEqual(order, sorted(order))
        by = {r.outcome_id: r for r in base}
        self.assertEqual((by["a"].relationship, by["a"].decision_id), (R.ATTRIBUTED, "pd_1"))   # before D2: only D1 is a candidate
        self.assertEqual((by["b"].relationship, by["b"].reason), (R.NOT_ATTRIBUTED, "decision_interrupted"))
        self.assertEqual(list(by["g"].metadata["candidate_decision_ids"]), ["pd_1", "pd_2"])
        self.assertEqual(by["g"].relationship, R.AMBIGUOUS)                                    # after D1 and D2, none interrupted yet
        self.assertEqual(by["c"].relationship, R.PRE_DECISION)
        self.assertEqual(by["d"].method, M.DIRECT)
        self.assertEqual(by["e"].reason, "outcome_type_not_temporally_attributable")
        self.assertEqual(by["f"].reason, "outside_window")

    def test_attribute_all_rejects_non_outcomes(self):
        with self.assertRaises(ContractError):
            attribute_all([out(), "junk"], [dec()])


class SafetyTests(unittest.TestCase):
    FILES = [ROOT / "ares_attribution" / n for n in ("__init__.py", "contract.py", "rules.py", "rules_v2.py")]
    ALLOWED = {"hashlib", "json", "math", "dataclasses", "datetime", "enum", "types", "typing", "ares_attribution",
               "ares_evidence", "ares_outcomes"}
    BANNED = ("main", "fastapi", "starlette", "telethon", "sqlalchemy", "asyncpg", "aiosqlite", "psycopg2", "asyncio",
              "aiohttp", "httpx", "requests", "socket", "urllib", "pickle", "os", "subprocess", "random", "time",
              "openai", "anthropic", "ares_decisions", "ares_shadow", "ares_osint", "scout", "client_state",
              "language_layer", "ares_programs")

    def test_imports_calls_and_no_clock(self):
        self.assertEqual({f.name for f in ROOT.joinpath("ares_attribution").glob("*.py")},
                         {"__init__.py", "contract.py", "rules.py", "rules_v2.py", "evaluator.py", "readonly_provider.py"})   # 5E, 5G
        for f in self.FILES:
            src = f.read_text(encoding="utf-8")
            for n in ast.walk(ast.parse(src)):
                mods = ([a.name for a in n.names] if isinstance(n, ast.Import)
                        else [n.module or ""] if isinstance(n, ast.ImportFrom) else [])
                for m in mods:
                    self.assertNotIn(m.split(".")[0], self.BANNED, f"{f.name}: {m}")
                    self.assertIn(m.split(".")[0], self.ALLOWED, f"{f.name}: {m}")
                    self.assertNotIn(m, {"ares_outcomes.repository", "ares_outcomes.store", "ares_outcomes.migrate",
                                         "ares_outcomes.capture", "ares_outcomes.joiner", "ares_decisions.recorder"})
                self.assertNotIsInstance(n, (ast.AsyncFunctionDef, ast.Await))
                if isinstance(n, ast.Call):
                    fn = n.func
                    name = fn.id if isinstance(fn, ast.Name) else fn.attr if isinstance(fn, ast.Attribute) else ""
                    self.assertNotIn(name, {"now", "utcnow", "today", "time", "time_ns", "monotonic", "open", "eval",
                                            "exec", "compile", "__import__", "fromtimestamp"}, f"{f.name}:{name}")
            for w in ("create table", "insert into"):
                self.assertNotIn(w, src.lower(), f.name)
            attrs = {n.attr for n in ast.walk(ast.parse(src)) if isinstance(n, ast.Attribute)}
            self.assertFalse(attrs & {"content", "text", "message", "history"}, f.name)          # never reads message text

    def test_import_pulls_no_runtime(self):
        import subprocess
        import sys
        code = ("import sys, ares_attribution;"
                "bad=[m for m in ('main','fastapi','telethon','sqlalchemy','asyncio','socket','requests','httpx',"
                "'ares_decisions','ares_shadow','ares_osint','ares_outcomes.repository','ares_outcomes.capture',"
                "'ares_programs') if m in sys.modules]; print(','.join(bad)); sys.exit(1 if bad else 0)")
        r = subprocess.run([sys.executable, "-c", code], cwd=str(ROOT), capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)

    def test_not_wired_into_production(self):
        prod = [ROOT / n for n in ("main.py", "client_state.py", "scout.py", "run.py")]
        for d in ("ares_decisions", "ares_shadow", "ares_osint", "ares_evidence", "ares_outcomes", "ares_programs"):
            prod += list((ROOT / d).rglob("*.py"))
        for f in prod:
            if f.exists():
                self.assertNotIn("ares_attribution", f.read_text(encoding="utf-8"), str(f))


if __name__ == "__main__":
    unittest.main()
