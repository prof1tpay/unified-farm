import copy
import dataclasses
import json
import unittest
from datetime import datetime, timedelta, timezone

from ares_attribution.contract import (REASONS, AttributionConfidence as C, AttributionPolicy, AttributionResult,
                                       DecisionRef, Interruption, InterruptionKind, Method as M, OutcomePolicy,
                                       PolicyKind, Relationship as R, compute_id, make_result)
from ares_evidence.contracts import ContractError
from ares_outcomes.contracts import OutcomeType

T0 = datetime(2026, 10, 2, 12, 0, tzinfo=timezone.utc)
D = DecisionRef("pd_1", 5, T0)


def ok(**kw):
    args = dict(relationship=R.ATTRIBUTED, method=M.TEMPORAL, reason="temporal_unique_eligible_decision",
                observed_at=T0 + timedelta(minutes=5), decision=D, metadata={"outcome_type": "CONTINUED", "n": [1]})
    args.update(kw)
    return make_result("o1", args.pop("relationship"), args.pop("method"), args.pop("reason"), **args)


class ContractTests(unittest.TestCase):
    def test_vocabularies(self):
        self.assertEqual({r.value for r in R}, {"ATTRIBUTED", "NOT_ATTRIBUTED", "PRE_DECISION", "AMBIGUOUS", "INELIGIBLE", "UNKNOWN"})
        self.assertEqual({m.value for m in M}, {"DIRECT", "TEMPORAL", "NONE"})
        self.assertEqual({c.value for c in C}, {"HIGH", "LOW", "NONE"})
        self.assertEqual(set(REASONS), set(R))
        allr = [x for v in REASONS.values() for x in v]
        self.assertEqual(len(allr), len(set(allr)))                    # a reason code belongs to exactly one relationship

    def test_valid_attributed_temporal_and_direct(self):
        t = ok()
        self.assertEqual((t.relationship, t.method, t.confidence, t.decision_id), (R.ATTRIBUTED, M.TEMPORAL, C.LOW, "pd_1"))
        d = ok(method=M.DIRECT, reason="explicit_decision_id_verified")
        self.assertEqual((d.method, d.confidence), (M.DIRECT, C.HIGH))
        self.assertEqual(t.decision_created_at, T0)
        self.assertEqual(t.contract_version, "attribution.v1")
        self.assertTrue(t.attribution_id.startswith("at_"))

    def test_confidence_is_a_category_not_a_score(self):
        for f in dataclasses.fields(AttributionResult):
            self.assertNotIn("score", f.name)
        self.assertFalse(any(isinstance(getattr(ok(), f.name), float) for f in dataclasses.fields(AttributionResult)))
        for rel, reason in ((R.NOT_ATTRIBUTED, "outside_window"), (R.PRE_DECISION, "observed_before_decision"),
                            (R.INELIGIBLE, "outcome_type_not_supported"), (R.UNKNOWN, "explicit_decision_unknown")):
            r = make_result("o1", rel, M.NONE, reason, observed_at=T0)
            self.assertEqual((r.method, r.confidence, r.decision_id, r.decision_created_at), (M.NONE, C.NONE, None, None))
        a = make_result("o1", R.AMBIGUOUS, M.NONE, "multiple_eligible_decisions", observed_at=T0,
                        metadata={"candidate_decision_ids": ["pd_1", "pd_2"]})
        self.assertEqual((a.confidence, a.decision_id), (C.NONE, None))

    def test_attributed_requires_strictly_after_decision(self):
        for at in (T0, T0 - timedelta(seconds=1), T0 - timedelta(days=1)):
            with self.assertRaises(ContractError, msg=str(at)):
                ok(observed_at=at)
        ok(observed_at=T0 + timedelta(microseconds=1))

    def test_invariants_rejected(self):
        bad = [
            dict(relationship=R.ATTRIBUTED, method=M.NONE, reason="temporal_unique_eligible_decision"),
            dict(relationship=R.NOT_ATTRIBUTED, method=M.TEMPORAL, reason="outside_window"),
            dict(reason="outside_window"),                                             # reason of another relationship
            dict(method=M.DIRECT),                                                     # direct needs the direct reason
            dict(method=M.TEMPORAL, reason="explicit_decision_id_verified"),
            dict(decision=None),                                                       # attributed without decision
            dict(relationship=R.PRE_DECISION, method=M.NONE, reason="observed_before_decision"),   # with a decision attached
            dict(relationship=R.AMBIGUOUS, method=M.NONE, reason="multiple_eligible_decisions", decision=None),  # no candidates
        ]
        for kw in bad:
            with self.assertRaises(ContractError, msg=str(kw)):
                ok(**kw)
        for cands in (["pd_1"], ["pd_2", "pd_1"], ["pd_1", "pd_1"], [1, 2], "pd_1,pd_2"):
            with self.assertRaises(ContractError, msg=str(cands)):
                make_result("o1", R.AMBIGUOUS, M.NONE, "multiple_eligible_decisions", observed_at=T0,
                            metadata={"candidate_decision_ids": cands})
        with self.assertRaises(ContractError):
            make_result("o1", R.NOT_ATTRIBUTED, M.NONE, "outside_window", observed_at=T0,
                        metadata={"candidate_decision_ids": ["a", "b"]})

    def test_confidence_must_match_method(self):
        t = ok()
        with self.assertRaises(ContractError):
            dataclasses.replace(t, confidence=C.HIGH)
        with self.assertRaises(ContractError):
            dataclasses.replace(ok(method=M.DIRECT, reason="explicit_decision_id_verified"), confidence=C.LOW)

    def test_timezone_aware_only(self):
        with self.assertRaises(ContractError):
            ok(observed_at=datetime(2026, 10, 2, 13, 0))                               # naive
        with self.assertRaises(ContractError):
            make_result("o1", R.PRE_DECISION, M.NONE, "observed_before_decision", observed_at=datetime(2026, 1, 1))
        with self.assertRaises(ContractError):
            DecisionRef("pd_1", 5, datetime(2026, 10, 2, 12, 0))
        with self.assertRaises(ContractError):
            DecisionRef("pd_1", 5, T0, reply_completed_at=datetime(2026, 10, 2, 13, 0))
        with self.assertRaises(ContractError):
            Interruption("FOLLOWUP", 5, datetime(2026, 10, 2, 13, 0))
        plus2 = timezone(timedelta(hours=2))
        r = ok(observed_at=datetime(2026, 10, 2, 14, 5, tzinfo=plus2))                 # aware, other offset: compared as instants
        self.assertEqual(r.observed_at, T0 + timedelta(minutes=5))

    def test_decision_ref_validation(self):
        for args in (("", 5, T0), (None, 5, T0), ("pd_1", "5", T0), ("pd_1", True, T0), ("pd_1", 5, "2026-10-02")):
            with self.assertRaises(ContractError, msg=str(args)):
                DecisionRef(*args)
        with self.assertRaises(ContractError):
            DecisionRef("pd_1", 5, T0, reply_completed_at=T0 - timedelta(seconds=1))
        self.assertEqual(DecisionRef.of({"decision_id": "pd_1", "chat_id": 5, "created_at": T0}), D)

        class PD:
            decision_id, chat_id, created_at = "pd_1", 5, T0
        self.assertEqual(DecisionRef.of(PD()), D)

    def test_policy_validation(self):
        OutcomePolicy(PolicyKind.WINDOW, 60, "r")
        for args in ((PolicyKind.WINDOW, None, "r"), (PolicyKind.WINDOW, 0, "r"), (PolicyKind.WINDOW, -5, "r"),
                     (PolicyKind.WINDOW, float("inf"), "r"), (PolicyKind.WINDOW, True, "r"), (PolicyKind.UNKNOWN, 60, "r"),
                     (PolicyKind.DIRECT_ONLY, 5, "r"), (PolicyKind.WINDOW, 60, ""), ("BOGUS", None, "r")):
            with self.assertRaises(ContractError, msg=str(args)):
                OutcomePolicy(*args)
        with self.assertRaises(ContractError):
            AttributionPolicy({"NOT_A_TYPE": OutcomePolicy(PolicyKind.UNKNOWN, None, "r")})
        with self.assertRaises(ContractError):
            AttributionPolicy({OutcomeType.DEPOSIT: 3600})
        p = AttributionPolicy({OutcomeType.DEPOSIT: OutcomePolicy(PolicyKind.UNKNOWN, None, "r")})
        with self.assertRaises(TypeError):
            p.outcome_policies[OutcomeType.CONTINUED] = None

    def test_immutable(self):
        r = ok()
        with self.assertRaises(dataclasses.FrozenInstanceError):
            r.relationship = R.AMBIGUOUS
        with self.assertRaises(TypeError):
            r.metadata["x"] = 1
        with self.assertRaises(AttributeError):
            r.metadata["n"].append(2)                                                  # nested list is a tuple
        with self.assertRaises(dataclasses.FrozenInstanceError):
            D.chat_id = 9
        meta = {"a": [1]}
        r2 = ok(metadata={"outcome_type": "X", **meta})
        meta["a"].append(2)
        self.assertEqual(r2.to_dict()["metadata"]["a"], [1])

    def test_serialization_round_trip(self):
        items = [ok(), ok(method=M.DIRECT, reason="explicit_decision_id_verified"),
                 make_result("o2", R.AMBIGUOUS, M.NONE, "multiple_eligible_decisions", observed_at=T0,
                             metadata={"candidate_decision_ids": ["pd_1", "pd_2"], "outcome_type": "CONTINUED"}),
                 make_result("o3", R.PRE_DECISION, M.NONE, "observed_at_decision_time", observed_at=T0)]
        for r in items:
            d = json.loads(json.dumps(r.to_dict()))
            r2 = AttributionResult.from_dict(d)
            self.assertEqual(r2, r)
            self.assertEqual(r2.to_dict(), r.to_dict())

    def test_from_dict_strict_and_tamper_evident(self):
        good = ok().to_dict()
        for k in list(good):
            bad = copy.deepcopy(good)
            del bad[k]
            with self.assertRaises(ContractError, msg=k):
                AttributionResult.from_dict(bad)
        cases = []
        for k, v in (("extra", 1), ("relationship", "ATTRIBUTED_MAYBE"), ("method", "ML"), ("confidence", "0.87"),
                     ("attribution_id", "at_forged"), ("decision_id", "pd_other"), ("outcome_id", "o_other"),
                     ("observed_at", "2026-10-02T11:00:00+00:00"), ("observed_at", "2026-10-02T12:05:00"),
                     ("reason", "because"), ("contract_version", "attribution.v9"), ("metadata", [])):
            b = copy.deepcopy(good)
            b[k] = v
            cases.append(b)
        for b in cases:
            with self.assertRaises(ContractError, msg=str(b)[:80]):
                AttributionResult.from_dict(b)
        for junk in (None, [], "x"):
            with self.assertRaises(ContractError):
                AttributionResult.from_dict(junk)

    def test_id_is_deterministic_and_content_based(self):
        self.assertEqual(ok().attribution_id, ok().attribution_id)
        self.assertEqual(ok().attribution_id, compute_id("pd_1", "o1", "ATTRIBUTED", "TEMPORAL", None))
        self.assertNotEqual(ok().attribution_id, ok(method=M.DIRECT, reason="explicit_decision_id_verified").attribution_id)


if __name__ == "__main__":
    unittest.main()
