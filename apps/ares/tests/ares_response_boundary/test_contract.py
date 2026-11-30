import copy
import dataclasses
import json
import unittest
from datetime import datetime, timedelta, timezone

from ares_evidence.contracts import ContractError
from ares_response_boundary import contract as C
from ares_response_boundary.contract import BoundaryStatus as S, ResponseBoundary
from ares_response_boundary.recorder import build_failed, build_sent

T0 = datetime(2026, 10, 2, 12, 0, tzinfo=timezone.utc)


def sent(**kw):
    a = dict(chat_id=5, telegram_message_id=900, sent_at=T0, decision_id="pd_1", part_index=0, parts_total=2,
             timestamp_source="send_path_clock")
    a.update(kw)
    return build_sent(**a)


class ContractTests(unittest.TestCase):
    def test_valid_sent_and_failed(self):
        s = sent()
        self.assertEqual((s.status, s.telegram_message_id, s.decision_id, s.is_boundary), (S.SENT, 900, "pd_1", True))
        self.assertEqual(s.contract_version, "response_boundary.v1")
        self.assertEqual(dict(s.metadata)["linkage"], "decision")
        f = build_failed(chat_id=5, failed_at=T0, decision_id="pd_1", part_index=0, parts_total=1, timestamp_source="x")
        self.assertEqual((f.status, f.telegram_message_id, f.is_boundary), (S.FAILED, None, False))   # never a boundary

    def test_status_vocabulary(self):
        self.assertEqual({x.value for x in S}, {"SENT", "FAILED"})
        for bad in ("sent", "OK", "", None, "PENDING"):
            d = sent().to_dict()
            d["status"] = bad
            with self.assertRaises(ContractError, msg=repr(bad)):
                ResponseBoundary.from_dict(d)

    def test_sent_needs_real_message_id_failed_has_none(self):
        for mid in (None, 0, -1, "900", True, 1.5):
            with self.assertRaises(ContractError, msg=repr(mid)):
                sent(telegram_message_id=mid)
        d = build_failed(chat_id=5, failed_at=T0, timestamp_source="x").to_dict()
        d["telegram_message_id"] = 5
        with self.assertRaises(ContractError):
            ResponseBoundary.from_dict(d)

    def test_unlinked_is_explicit(self):
        u = sent(decision_id=None)
        self.assertEqual((u.decision_id, dict(u.metadata)["linkage"]), (None, "unlinked"))
        d = u.to_dict()
        d["metadata"]["linkage"] = "decision"
        with self.assertRaises(ContractError):
            ResponseBoundary.from_dict(d)
        d = sent().to_dict()
        d["metadata"]["linkage"] = "unlinked"
        with self.assertRaises(ContractError):
            ResponseBoundary.from_dict(d)
        for bad in ("x_1", "pd_", 5, ""):
            with self.assertRaises(ContractError, msg=repr(bad)):
                sent(decision_id=bad)

    def test_timestamp_rules(self):
        with self.assertRaises(ContractError):
            sent(sent_at=datetime(2026, 10, 2, 12, 0))              # naive
        with self.assertRaises(ContractError):
            sent(sent_at="2026-10-02T12:00:00+00:00")                # must be a datetime from the caller
        with self.assertRaises(ContractError):
            sent(timestamp_source="")                                # the source of sent_at is mandatory
        with self.assertRaises(ContractError):
            sent(telegram_date=datetime(2026, 10, 2))
        s = sent(telegram_date=T0 - timedelta(seconds=1))
        self.assertEqual(s.sent_at, T0)                              # telegram date is metadata, never sent_at
        self.assertEqual(dict(s.metadata)["telegram_date"], (T0 - timedelta(seconds=1)).isoformat())

    def test_parts_metadata(self):
        for pi, pt in ((2, 2), (-1, 2), (0, 0), (True, 2), (0, None), (None, 2), ("0", 2)):
            with self.assertRaises(ContractError, msg=str((pi, pt))):
                sent(part_index=pi, parts_total=pt)
        sent(part_index=None, parts_total=None)

    def test_deterministic_id(self):
        self.assertEqual(sent().response_boundary_id, sent().response_boundary_id)
        self.assertTrue(sent().response_boundary_id.startswith("rb_"))
        self.assertNotEqual(sent().response_boundary_id, sent(telegram_message_id=901).response_boundary_id)
        self.assertNotEqual(sent().response_boundary_id, sent(chat_id=6).response_boundary_id)
        # SENT identity = chat + Telegram message id; other content does not change the id (it would conflict, not fork)
        self.assertEqual(sent().response_boundary_id, sent(sent_at=T0 + timedelta(seconds=3)).response_boundary_id)
        a = build_failed(chat_id=5, failed_at=T0, part_index=0, parts_total=1, timestamp_source="x")
        b = build_failed(chat_id=5, failed_at=T0 + timedelta(seconds=1), part_index=0, parts_total=1, timestamp_source="x")
        self.assertEqual(a.response_boundary_id, build_failed(chat_id=5, failed_at=T0, part_index=0, parts_total=1,
                                                              timestamp_source="x").response_boundary_id)
        self.assertNotEqual(a.response_boundary_id, b.response_boundary_id)
        self.assertEqual(C.compute_id("SENT", 5, 900, "pd_1", 0, "x"), C.compute_id("SENT", 5, 900, None, 7, "y"))

    def test_immutable(self):
        s = sent()
        with self.assertRaises(dataclasses.FrozenInstanceError):
            s.status = S.FAILED
        with self.assertRaises(TypeError):
            s.metadata["x"] = 1
        extra = {"k": [1]}
        s2 = sent(extra=extra)
        extra["k"].append(2)
        self.assertEqual(s2.to_dict()["metadata"]["k"], [1])
        with self.assertRaises(ContractError):
            sent(extra={"linkage": "x"})                              # cannot override contract metadata

    def test_serialization_round_trip_and_strictness(self):
        for b in (sent(), sent(decision_id=None, telegram_date=T0), build_failed(chat_id=5, failed_at=T0, decision_id="pd_2", timestamp_source="s")):
            d = json.loads(json.dumps(b.to_dict()))
            self.assertEqual(ResponseBoundary.from_dict(d), b)
            self.assertEqual(ResponseBoundary.from_dict(d).to_dict(), b.to_dict())
        good = sent().to_dict()
        for k in list(good):
            bad = copy.deepcopy(good)
            del bad[k]
            with self.assertRaises(ContractError, msg=k):
                ResponseBoundary.from_dict(bad)
        cases = []
        for k, v in (("extra", 1), ("contract_version", "response_boundary.v2"), ("response_boundary_id", "rb_forged"),
                     ("chat_id", 6), ("telegram_message_id", 901), ("sent_at", "2026-10-02T12:00:00"), ("metadata", [])):
            b = copy.deepcopy(good)
            b[k] = v
            cases.append(b)
        b = copy.deepcopy(good)
        del b["metadata"]["timestamp_source"]
        cases.append(b)
        for b in cases:
            with self.assertRaises(ContractError, msg=str(b)[:90]):
                ResponseBoundary.from_dict(b)
        for junk in (None, [], "x"):
            with self.assertRaises(ContractError):
                ResponseBoundary.from_dict(junk)

    def test_no_pickle_or_clock_in_pure_layers(self):
        import ast
        from pathlib import Path
        root = Path(__file__).resolve().parents[2] / "ares_response_boundary"
        for name in ("contract.py", "recorder.py", "repository.py", "store.py", "migrate.py"):
            tree = ast.parse((root / name).read_text(encoding="utf-8"))
            for n in ast.walk(tree):
                if isinstance(n, (ast.Import, ast.ImportFrom)):
                    mods = [a.name for a in n.names] if isinstance(n, ast.Import) else [n.module or ""]
                    for m in mods:
                        self.assertNotIn(m.split(".")[0], {"pickle", "random", "uuid", "time"}, f"{name}: {m}")
                if isinstance(n, ast.Call):
                    f = n.func
                    nm = f.id if isinstance(f, ast.Name) else f.attr if isinstance(f, ast.Attribute) else ""
                    self.assertNotIn(nm, {"now", "utcnow", "today", "time", "uuid4", "random", "fromtimestamp"}, f"{name}:{nm}")


if __name__ == "__main__":
    unittest.main()
