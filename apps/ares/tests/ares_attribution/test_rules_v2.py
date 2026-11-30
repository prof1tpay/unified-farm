import json
import random
import unittest
from datetime import datetime, timedelta, timezone

from ares_attribution.contract import (CONTRACT_VERSION, CONTRACT_VERSION_V2, AttributionPolicy, AttributionResult,
                                       DecisionRef, Interruption, Method as M, OutcomePolicy, PolicyKind,
                                       Relationship as R, make_result)
from ares_attribution.rules import attribute_outcome
from ares_attribution.rules_v2 import BoundaryRef, attribute_all_v2, attribute_outcome_v2, boundary_info
from ares_evidence.contracts import ContractError
from ares_outcomes.contracts import Outcome, OutcomeType as OT

T0 = datetime(2026, 10, 2, 12, 0, tzinfo=timezone.utc)
S, MIN, H = timedelta(seconds=1), timedelta(minutes=1), timedelta(hours=1)
POLICY = AttributionPolicy({OT.CONTINUED: OutcomePolicy(PolicyKind.WINDOW, 3600, "t"),
                            OT.DEPOSIT: OutcomePolicy(PolicyKind.UNKNOWN, None, "t"),
                            OT.DROPPED: OutcomePolicy(PolicyKind.DIRECT_ONLY, None, "t")})


def dec(did="pd_1", at=T0, chat=5):
    return DecisionRef(did, chat, at)


def bnd(did="pd_1", at=T0 + 14 * S, chat=5, status="SENT", idx=0, total=1, bid=None):
    return BoundaryRef(bid or f"rb_{did}_{idx}_{status}", did, chat, at, status, status == "SENT", idx, total)


def out(oid="o1", at=T0 + 5 * MIN, typ="CONTINUED", did=None, chat=5):
    return Outcome(outcome_id=oid, decision_id=did, chat_id=chat, observed_at=at, outcome_type=typ, value=None,
                   confidence=None, source="TELEGRAM_EVENT", metadata={})


def att(o, ds, bs, **kw):
    kw.setdefault("policy", POLICY)
    return attribute_outcome_v2(o, ds, bs, **kw)


class BoundaryWindowTests(unittest.TestCase):
    def test_attributed_after_boundary_with_v2_contract(self):
        r = att(out(), [dec()], [bnd()])
        self.assertEqual((r.relationship, r.method, r.confidence.value, r.decision_id), (R.ATTRIBUTED, M.TEMPORAL, "LOW", "pd_1"))
        self.assertEqual(r.contract_version, "attribution.v2")
        self.assertEqual(r.metadata["window_start"], "response_boundary")
        self.assertEqual(r.metadata["elapsed_since_boundary_seconds"], 300 - 14)
        self.assertEqual(list(r.metadata["response_boundary_ids"]), ["rb_pd_1_0_SENT"])
        self.assertTrue(r.metadata["reply_complete"])
        self.assertEqual(AttributionResult.from_dict(json.loads(json.dumps(r.to_dict()))), r)

    def test_outcome_between_decision_and_boundary_is_not_a_reaction(self):
        r = att(out(at=T0 + 10 * S), [dec()], [bnd(at=T0 + 14 * S)])               # after decision, before the reply was sent
        self.assertEqual((r.relationship, r.reason), (R.INELIGIBLE, "before_reply_completed"))
        r = att(out(at=T0 + 14 * S), [dec()], [bnd(at=T0 + 14 * S)])               # exactly at the boundary: not after
        self.assertEqual(r.reason, "before_reply_completed")
        self.assertEqual(att(out(at=T0 + 14 * S + timedelta(microseconds=1)), [dec()], [bnd()]).relationship, R.ATTRIBUTED)

    def test_window_is_measured_from_the_boundary_not_the_decision(self):
        # decision + 3600s+5s is outside a decision-based window, but only 3591s after the boundary (14s later)
        o = out(at=T0 + H + 5 * S)
        self.assertEqual(att(o, [dec()], [bnd()]).relationship, R.ATTRIBUTED)
        self.assertEqual(attribute_outcome(o, [dec()], policy=POLICY).reason, "outside_window")     # v1 (unchanged) says outside
        edge = out(at=T0 + 14 * S + H)
        self.assertEqual(att(edge, [dec()], [bnd()]).relationship, R.ATTRIBUTED)                   # inclusive upper bound
        r = att(out(at=T0 + 14 * S + H + timedelta(microseconds=1)), [dec()], [bnd()])
        self.assertEqual((r.relationship, r.reason), (R.NOT_ATTRIBUTED, "outside_window"))

    def test_multi_part_uses_last_sent_part(self):
        bs = [bnd(at=T0 + 14 * S, idx=0, total=2), bnd(at=T0 + 21 * S, idx=1, total=2)]
        self.assertEqual(att(out(at=T0 + 18 * S), [dec()], bs).reason, "before_reply_completed")   # between the two parts
        r = att(out(at=T0 + 30 * S), [dec()], bs)
        self.assertEqual((r.relationship, r.metadata["reply_complete"]), (R.ATTRIBUTED, True))
        partial = att(out(at=T0 + 30 * S), [dec()], [bnd(at=T0 + 14 * S, idx=0, total=2)])
        self.assertEqual((partial.relationship, partial.metadata["reply_complete"]), (R.ATTRIBUTED, False))   # flagged, not hidden


class MissingAndInvalidBoundaryTests(unittest.TestCase):
    def test_missing_boundary_means_temporal_unavailable_with_no_created_at_fallback(self):
        r = att(out(), [dec()], [])
        self.assertEqual((r.relationship, r.method, r.reason, r.decision_id), (R.UNKNOWN, M.NONE, "no_sent_response_boundary", None))
        self.assertEqual(list(r.metadata["unverifiable_decision_ids"]), ["pd_1"])
        self.assertEqual(attribute_outcome(out(), [dec()], policy=POLICY).relationship, R.ATTRIBUTED)   # v1 would have guessed

    def test_failed_boundary_is_never_used(self):
        r = att(out(), [dec()], [bnd(status="FAILED")])
        self.assertEqual((r.relationship, r.reason), (R.UNKNOWN, "no_sent_response_boundary"))
        self.assertEqual(r.metadata["failed_boundaries"], 1)
        r = att(out(), [dec()], [bnd(status="FAILED", at=T0 + 5 * S), bnd(at=T0 + 14 * S)])              # a SENT one exists too
        self.assertEqual((r.relationship, r.decision_id), (R.ATTRIBUTED, "pd_1"))
        bi = boundary_info(dec(), [bnd(status="FAILED")])
        self.assertEqual((bi.end, bi.failed), (None, 1))

    def test_invalid_boundaries_are_ignored_not_repaired(self):
        for b in (bnd(at=T0), bnd(at=T0 - 5 * S), bnd(chat=9)):                  # not after decision / other chat
            r = att(out(), [dec()], [b])
            self.assertEqual(r.reason, "no_sent_response_boundary", b)
        self.assertEqual(boundary_info(dec(), [bnd(at=T0)]).invalid, 1)
        unlinked = BoundaryRef("rb_x", None, 5, T0 + 14 * S, "SENT", True)
        self.assertEqual(att(out(), [dec()], [unlinked]).reason, "no_sent_response_boundary")   # never matched by guessing
        other = bnd(did="pd_other")
        self.assertEqual(att(out(), [dec()], [other]).reason, "no_sent_response_boundary")

    def test_boundary_ref_validation_and_duck_typing(self):
        class MD:
            response_boundary_id, decision_id, chat_id, sent_at, is_boundary = "rb_1", "pd_1", 5, T0 + 14 * S, True
            status = type("S", (), {"value": "SENT"})()
            metadata = {"part_index": 0, "parts_total": 1}
        r = att(out(), [dec()], [MD()])
        self.assertEqual(r.relationship, R.ATTRIBUTED)
        for bad in ({"boundary_id": "", "decision_id": "pd_1", "chat_id": 5, "sent_at": T0, "status": "SENT", "is_boundary": True},
                    {"boundary_id": "x", "decision_id": "pd_1", "chat_id": 5, "sent_at": datetime(2026, 1, 1), "status": "SENT", "is_boundary": True},
                    {"boundary_id": "x", "decision_id": "pd_1", "chat_id": 5, "sent_at": T0, "status": "MAYBE", "is_boundary": True}):
            with self.assertRaises(ContractError):
                BoundaryRef.of(bad)

    def test_decision_without_boundary_blocks_unique_claim(self):
        # D1 (old, no boundary) and D2 (with boundary) both could be the one: no unique claim, no fallback
        d1, d2 = dec("pd_1", T0), dec("pd_2", T0 + 20 * MIN)
        r = att(out(at=T0 + 30 * MIN), [d1, d2], [bnd("pd_2", T0 + 20 * MIN + 14 * S)])
        self.assertEqual((r.relationship, r.reason), (R.UNKNOWN, "no_sent_response_boundary"))
        self.assertEqual(list(r.metadata["unverifiable_decision_ids"]), ["pd_1"])
        # once the boundary-less decision is outside the window it no longer matters
        far = att(out(at=T0 + 3 * H), [d1, dec("pd_2", T0 + 2 * H + 50 * MIN)], [bnd("pd_2", T0 + 2 * H + 50 * MIN + 14 * S)])
        self.assertEqual((far.relationship, far.decision_id), (R.ATTRIBUTED, "pd_2"))


class AmbiguityAndOrderTests(unittest.TestCase):
    def test_multiple_boundary_verified_candidates_are_ambiguous(self):
        d1, d2 = dec("pd_1", T0), dec("pd_2", T0 + 10 * MIN)
        bs = [bnd("pd_1", T0 + 14 * S), bnd("pd_2", T0 + 10 * MIN + 14 * S)]
        r = att(out(at=T0 + 20 * MIN), [d2, d1], bs)
        self.assertEqual((r.relationship, r.decision_id, r.confidence.value), (R.AMBIGUOUS, None, "NONE"))
        self.assertEqual(list(r.metadata["candidate_decision_ids"]), ["pd_1", "pd_2"])
        for k in ("latest", "nearest", "score"):
            self.assertNotIn(k, json.dumps(r.to_dict()))

    def test_outcome_before_second_boundary_leaves_one_candidate(self):
        d1, d2 = dec("pd_1", T0), dec("pd_2", T0 + 10 * MIN)
        bs = [bnd("pd_1", T0 + 14 * S), bnd("pd_2", T0 + 10 * MIN + 14 * S)]
        r = att(out(at=T0 + 10 * MIN + 5 * S), [d1, d2], bs)      # D2 created but its reply not yet sent
        self.assertEqual((r.relationship, r.decision_id), (R.ATTRIBUTED, "pd_1"))

    def test_pre_decision_and_boundary_pre(self):
        r = att(out(at=T0 - MIN), [dec()], [bnd()])
        self.assertEqual((r.relationship, r.reason), (R.PRE_DECISION, "observed_before_decision"))
        self.assertEqual(att(out(at=T0), [dec()], [bnd()]).reason, "observed_at_decision_time")

    def test_interruption_after_boundary(self):
        fu = Interruption("FOLLOWUP", 5, T0 + 30 * MIN)
        r = att(out(at=T0 + 40 * MIN), [dec()], [bnd()], interruptions=[fu])
        self.assertEqual((r.relationship, r.reason), (R.NOT_ATTRIBUTED, "decision_interrupted"))
        before_boundary = Interruption("FIXED_TRIGGER", 5, T0 + 5 * S)                     # before the reply was even sent
        self.assertEqual(att(out(at=T0 + 40 * MIN), [dec()], [bnd()], interruptions=[before_boundary]).relationship, R.ATTRIBUTED)

    def test_policy_types_and_direct_path_unchanged(self):
        self.assertEqual(att(out(typ="DEPOSIT"), [dec()], [bnd()]).reason, "window_unknown_for_outcome_type")
        self.assertEqual(att(out(typ="DROPPED"), [dec()], [bnd()]).reason, "outcome_type_not_temporally_attributable")
        self.assertEqual(att(out(typ="PAYMENT_SUCCESS"), [dec()], [bnd()]).reason, "outcome_type_not_supported")
        d = att(out(did="pd_1", typ="DEPOSIT", at=T0 + 100 * H), [dec()], [])             # explicit id needs no boundary (v1 rule)
        self.assertEqual((d.relationship, d.method, d.contract_version), (R.ATTRIBUTED, M.DIRECT, "attribution.v2"))
        self.assertEqual(att(out(did="pd_zzz"), [dec()], [bnd()]).reason, "explicit_decision_unknown")
        self.assertEqual(att(out(did="pd_1", chat=6), [dec()], [bnd()]).reason, "explicit_decision_chat_mismatch")
        self.assertEqual(att(out(did="pd_1", at=T0), [dec()], [bnd()]).relationship, R.PRE_DECISION)

    def test_no_decision_in_chat_and_other_chat(self):
        self.assertEqual(att(out(), [], []).reason, "no_decision_in_chat")
        self.assertEqual(att(out(chat=6), [dec()], [bnd()]).reason, "no_decision_in_chat")

    def test_deterministic_permutations(self):
        ds = [dec("pd_1"), dec("pd_2", T0 + 10 * MIN), dec("pd_3", T0 - 5 * H)]
        bs = [bnd("pd_1", T0 + 14 * S), bnd("pd_2", T0 + 10 * MIN + 14 * S), bnd("pd_2", T0 + 10 * MIN + 5 * S, status="FAILED", idx=1)]
        outs = [out("a", T0 + 5 * MIN), out("b", T0 + 20 * MIN), out("c", T0 - MIN), out("d", T0 + 8 * H),
                out("e", T0 + 5 * MIN, did="pd_1"), out("a", T0 + 5 * MIN)]
        its = [Interruption("FOLLOWUP", 5, T0 + 3 * H)]
        base = attribute_all_v2(outs, ds, bs, interruptions=its, policy=POLICY)
        self.assertEqual(len(base), 5)
        rnd = random.Random(2)
        for _ in range(25):
            o2, d2, b2 = outs[:], ds[:], bs[:]
            rnd.shuffle(o2), rnd.shuffle(d2), rnd.shuffle(b2)
            self.assertEqual(attribute_all_v2(o2, d2, b2, interruptions=its, policy=POLICY), base)
        by = {r.outcome_id: r for r in base}
        self.assertEqual((by["a"].relationship, by["a"].decision_id), (R.ATTRIBUTED, "pd_1"))
        self.assertEqual(by["b"].relationship, R.AMBIGUOUS)
        self.assertEqual((by["c"].relationship, by["c"].reason), (R.NOT_ATTRIBUTED, "outside_window"))   # only pd_3 (5h earlier, no boundary) precedes it
        self.assertEqual(by["e"].method, M.DIRECT)

    def test_v1_untouched_and_versions_separate(self):
        v1 = attribute_outcome(out(), [dec()], policy=POLICY)
        self.assertEqual(v1.contract_version, CONTRACT_VERSION)
        self.assertEqual(att(out(), [dec()], [bnd()]).contract_version, CONTRACT_VERSION_V2)
        d = att(out(), [dec()], [bnd()]).to_dict()
        d["contract_version"] = "attribution.v1"                                           # id/reason checks are version-bound
        with self.assertRaises(ContractError):
            AttributionResult.from_dict(d)
        r = make_result("o1", R.UNKNOWN, M.NONE, "no_sent_response_boundary", observed_at=T0, contract_version="attribution.v2")
        self.assertEqual(r.reason, "no_sent_response_boundary")
        with self.assertRaises(ContractError):
            make_result("o1", R.UNKNOWN, M.NONE, "no_sent_response_boundary", observed_at=T0)   # not valid in v1
        with self.assertRaises(ContractError):
            attribute_all_v2([out(), "junk"], [dec()], [])

    def test_inputs_not_mutated(self):
        o, ds, bs = out(), [dec()], [bnd()]
        att(o, ds, bs)
        self.assertEqual((o.to_dict(), ds, bs), (out().to_dict(), [dec()], [bnd()]))
        self.assertIsNone(o.decision_id)


if __name__ == "__main__":
    unittest.main()
