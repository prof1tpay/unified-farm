import ast
import asyncio
import copy
import json
import random
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

from sqlalchemy import event, text
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

from ares_attribution import evaluator as ev
from ares_attribution.contract import (AttributionPolicy, DecisionRef, Interruption, Method as M, OutcomePolicy,
                                       PolicyKind, Relationship as R, make_result)
from ares_attribution.evaluator import (EvaluationIntegrityError, check_temporal_integrity, evaluate, evaluate_from)
from ares_attribution.readonly_provider import SqlReadOnlyProvider, read_only_sql
from ares_decisions import migrate as dec_migrate
from ares_evidence.contracts import ContractError
from ares_outcomes import migrate as out_migrate
from ares_outcomes.contracts import Outcome, OutcomeType as OT

ROOT = Path(__file__).resolve().parents[2]
T0 = datetime(2026, 10, 2, 12, 0, tzinfo=timezone.utc)
MIN = timedelta(minutes=1)
H = timedelta(hours=1)

POLICY = AttributionPolicy({
    OT.CONTINUED: OutcomePolicy(PolicyKind.WINDOW, 3600, "test"),
    OT.DEPOSIT: OutcomePolicy(PolicyKind.WINDOW, 86400, "test"),
    OT.REGISTRATION: OutcomePolicy(PolicyKind.UNKNOWN, None, "test"),
    OT.DROPPED: OutcomePolicy(PolicyKind.DIRECT_ONLY, None, "test"),
})


def dec(did="pd_1", at=T0, chat=5):
    return DecisionRef(did, chat, at)


def out(oid="o1", at=T0 + 5 * MIN, typ="CONTINUED", did=None, chat=5):
    return Outcome(outcome_id=oid, decision_id=did, chat_id=chat, observed_at=at, outcome_type=typ, value=None,
                   confidence=None, source="TELEGRAM_EVENT", metadata={})


def rel(res):
    return dict(res.relationships)


class EvaluateTests(unittest.TestCase):
    def test_empty_dataset(self):
        r = evaluate([], [], policy=POLICY)
        self.assertEqual((r.decisions, r.outcomes, r.outcomes_loaded, r.chats, r.results), (0, 0, 0, 0, ()))
        self.assertTrue(all(n == 0 for n in rel(r).values()))
        self.assertEqual(set(rel(r)), {x.value for x in R})                       # every relationship is listed, with 0
        self.assertIsNone(r.percent(0))                                           # no denominator -> None, not 0.0
        d = r.to_dict()
        self.assertTrue(all(v["percent"] is None for v in d["coverage"].values()))
        self.assertEqual((r.latency.count, r.latency.minimum, r.latency.maximum, r.latency.median, r.latency.seconds),
                         (0, None, None, None, ()))                               # no statistics invented
        self.assertEqual(d["by_outcome_type"], {})
        json.dumps(d)

    def test_one_decision_one_outcome_temporal(self):
        r = evaluate([dec()], [out()], policy=POLICY)
        self.assertEqual((r.decisions, r.outcomes, r.chats), (1, 1, 1))
        self.assertEqual(rel(r)["ATTRIBUTED"], 1)
        self.assertEqual(dict(r.methods), {"DIRECT": 0, "TEMPORAL": 1, "NONE": 0})
        self.assertEqual(r.percent(1), 100.0)
        self.assertEqual((r.latency.count, r.latency.seconds, r.latency.median), (1, (300.0,), 300.0))
        self.assertEqual(r.integrity_checked, 1)

    def test_direct(self):
        r = evaluate([dec()], [out(did="pd_1", typ="DEPOSIT", at=T0 + 100 * H)], policy=POLICY)
        self.assertEqual((rel(r)["ATTRIBUTED"], dict(r.methods)["DIRECT"]), (1, 1))
        self.assertEqual(r.results[0].confidence.value, "HIGH")

    def test_pre_decision(self):
        r = evaluate([dec()], [out(at=T0 - MIN), out("o2", at=T0)], policy=POLICY)
        self.assertEqual(rel(r)["PRE_DECISION"], 2)
        self.assertEqual(r.latency.count, 0)

    def test_ambiguous_and_multiple_decisions(self):
        ds = [dec("pd_1"), dec("pd_2", at=T0 + 10 * MIN), dec("pd_other", chat=9)]
        r = evaluate(ds, [out(at=T0 + 20 * MIN), out("o2", at=T0 + 5 * MIN)], policy=POLICY)
        self.assertEqual((rel(r)["AMBIGUOUS"], rel(r)["ATTRIBUTED"]), (1, 1))     # o1 after both, o2 before D2
        self.assertEqual(r.chats, 2)
        self.assertEqual(r.decisions, 3)
        amb = [x for x in r.results if x.relationship is R.AMBIGUOUS][0]
        self.assertEqual(list(amb.metadata["candidate_decision_ids"]), ["pd_1", "pd_2"])
        self.assertEqual(r.latency.count, 1)                                      # ambiguous results have no latency

    def test_outside_window_and_unknown_policy(self):
        r = evaluate([dec()], [out(at=T0 + 3 * H), out("o2", typ="REGISTRATION"), out("o3", typ="DROPPED"),
                               out("o4", typ="PAYMENT_SUCCESS")], policy=POLICY)
        c = rel(r)
        self.assertEqual((c["NOT_ATTRIBUTED"], c["UNKNOWN"], c["INELIGIBLE"]), (1, 1, 2))
        reasons = {(a, b): n for a, b, n in r.reasons}
        self.assertEqual(reasons[("NOT_ATTRIBUTED", "outside_window")], 1)
        self.assertEqual(reasons[("UNKNOWN", "window_unknown_for_outcome_type")], 1)
        self.assertEqual(reasons[("INELIGIBLE", "outcome_type_not_supported")], 1)
        types = dict((t, dict(cn)) for t, cn in r.by_outcome_type)
        self.assertEqual(set(types), {"CONTINUED", "REGISTRATION", "DROPPED", "PAYMENT_SUCCESS"})   # only present types
        self.assertEqual(types["REGISTRATION"]["UNKNOWN"], 1)
        self.assertEqual(types["REGISTRATION"]["total"], 1)

    def test_default_policy_makes_conversions_unknown(self):
        r = evaluate([dec()], [out(typ="DEPOSIT"), out("o2", typ="REGISTRATION"), out("o3", typ="PAYMENT_ATTEMPT")])
        self.assertEqual(rel(r)["UNKNOWN"], 3)

    def test_interruptions_are_used(self):
        r = evaluate([dec()], [out(at=T0 + 40 * MIN)], policy=POLICY, interruptions=[Interruption("FOLLOWUP", 5, T0 + 30 * MIN)])
        self.assertEqual(rel(r)["NOT_ATTRIBUTED"], 1)
        self.assertEqual(r.interruptions, 1)

    def test_latency_distribution_buckets(self):
        outs = [out(f"o{i}", at=T0 + s, typ="DEPOSIT") for i, s in enumerate(
            [timedelta(seconds=30), 3 * MIN, 10 * MIN, 90 * MIN, 5 * H, 20 * H])]
        r = evaluate([dec()], outs, policy=POLICY)
        self.assertEqual(r.latency.count, 6)
        self.assertEqual(dict(r.latency.buckets), {"<=1m": 1, "1m-5m": 1, "5m-30m": 1, "30m-2h": 1, "2h-12h": 1, ">12h": 1})
        self.assertEqual((r.latency.minimum, r.latency.maximum), (30.0, 72000.0))
        self.assertEqual(r.latency.median, (600.0 + 5400.0) / 2)
        self.assertEqual(list(r.latency.seconds), sorted(r.latency.seconds))

    def test_deterministic_and_order_independent(self):
        ds = [dec("pd_1"), dec("pd_2", at=T0 + 10 * MIN), dec("pd_3", chat=9, at=T0 - H)]
        outs = [out("a", at=T0 + 5 * MIN), out("b", at=T0 + 20 * MIN), out("c", at=T0 - MIN), out("d", did="pd_2", at=T0 + 15 * MIN),
                out("e", typ="REGISTRATION"), out("f", at=T0 + 4 * H), out("g", chat=9, at=T0 + 10 * MIN),
                out("a", at=T0 + 5 * MIN)]
        base = evaluate(ds, outs, policy=POLICY)
        self.assertEqual((base.outcomes_loaded, base.outcomes), (8, 7))            # exact duplicate collapsed, counted
        rnd = random.Random(5)
        for _ in range(25):
            d2, o2 = ds[:], outs[:]
            rnd.shuffle(d2), rnd.shuffle(o2)
            self.assertEqual(evaluate(d2, o2, policy=POLICY), base)
            self.assertEqual(json.dumps(evaluate(d2, o2, policy=POLICY).to_dict(), sort_keys=True),
                             json.dumps(base.to_dict(), sort_keys=True))
        self.assertEqual(sum(n for _, n in base.relationships), base.outcomes)     # counts add up exactly
        self.assertEqual(sum(n for _, n in base.methods), base.outcomes)

    def test_inputs_not_mutated_and_result_immutable(self):
        o, d = [out(), out("o2", did="pd_1")], [dec()]
        before = [x.to_dict() for x in o]
        r = evaluate(d, o, policy=POLICY)
        self.assertEqual([x.to_dict() for x in o], before)
        self.assertTrue(all(x.decision_id is None for x in (o[0],)))
        import dataclasses
        with self.assertRaises(dataclasses.FrozenInstanceError):
            r.decisions = 9
        self.assertIsInstance(r.results, tuple)

    def test_invalid_input(self):
        with self.assertRaises(ContractError):
            evaluate([dec()], [out(), "junk"])
        with self.assertRaises(ContractError):
            evaluate([dec("pd_1"), dec("pd_1", at=T0 + MIN)], [])
        with self.assertRaises(ContractError):
            evaluate([{"decision_id": "pd_1", "chat_id": 5, "created_at": datetime(2026, 1, 1)}], [])

    def test_unreadable_and_notes_are_reported(self):
        r = evaluate([], [], unreadable={"outcomes": 2, "decisions": 0}, notes=["x"])
        self.assertEqual(r.to_dict()["dataset"]["unreadable"], {"decisions": 0, "outcomes": 2})
        self.assertEqual(r.to_dict()["dataset"]["notes"], ["x"])


class IntegrityGuardTests(unittest.TestCase):
    def test_guard_accepts_real_results(self):
        r = evaluate([dec()], [out(), out("o2", at=T0 - MIN), out("o3", did="pd_1")], policy=POLICY)
        self.assertEqual(r.integrity_checked, 3)

    def test_guard_rejects_forged_pre_decision_for_a_post_decision_outcome(self):
        o = out(at=T0 + 5 * MIN)
        forged = make_result("o1", R.PRE_DECISION, M.NONE, "observed_before_decision", observed_at=o.observed_at)
        with self.assertRaises(EvaluationIntegrityError):
            check_temporal_integrity([forged], {"pd_1": dec()}, {"o1": o})

    def test_guard_rejects_forged_attributions(self):
        d = dec()
        o = out(at=T0 + 5 * MIN)
        wrong_decision = make_result("o1", R.ATTRIBUTED, M.TEMPORAL, "temporal_unique_eligible_decision",
                                     observed_at=o.observed_at, decision=DecisionRef("pd_2", 5, T0 + MIN))
        with self.assertRaises(EvaluationIntegrityError):
            check_temporal_integrity([wrong_decision], {"pd_1": d}, {"o1": o})
        direct_without_id = make_result("o1", R.ATTRIBUTED, M.DIRECT, "explicit_decision_id_verified",
                                        observed_at=o.observed_at, decision=d)
        with self.assertRaises(EvaluationIntegrityError):
            check_temporal_integrity([direct_without_id], {"pd_1": d}, {"o1": o})
        other_obs = make_result("o1", R.PRE_DECISION, M.NONE, "observed_before_decision", observed_at=T0 - MIN)
        with self.assertRaises(EvaluationIntegrityError):
            check_temporal_integrity([other_obs], {"pd_1": d}, {"o1": out(at=T0 - 2 * MIN)})


class ProviderTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.engine = create_async_engine("sqlite+aiosqlite://", poolclass=StaticPool)
        await dec_migrate.ensure_schema(self.engine)
        await out_migrate.ensure_schema(self.engine)
        async with self.engine.begin() as c:
            await c.execute(text("CREATE TABLE ai_activity (id integer primary key, user_id bigint, event_type text, created_at timestamp)"))
            for i, (pid, at) in enumerate((("pd_aaa", T0), ("pd_bbb", T0 + 10 * MIN))):
                await c.execute(text("INSERT INTO production_decisions (decision_id, chat_id, message_id, created_at, decision_path, metadata) "
                                     "VALUES (:d, 5, :m, :t, 'llm_reply', '{}')"), {"d": pid, "m": i + 1, "t": at.replace(tzinfo=None)})
            await c.execute(text("INSERT INTO ai_activity (user_id, event_type, created_at) VALUES (5, 'followup_sent', :t), (5, 'ai_call', :t), (NULL, 'followup_sent', :t)"),
                            {"t": (T0 + 30 * MIN).replace(tzinfo=None)})
        self.sf = async_sessionmaker(self.engine, expire_on_commit=False)
        from ares_outcomes.repository import OutcomeRepository
        repo = OutcomeRepository(self.sf)
        await repo.save(out("telegram:5:1", at=T0 + 5 * MIN))
        await repo.save(out("telegram:5:2", at=T0 + 20 * MIN))
        await repo.save(out("postback:5:deposit_success:e1", typ="DEPOSIT", did="pd_aaa", at=T0 + 25 * MIN))
        self.statements = []

        @event.listens_for(self.engine.sync_engine, "before_cursor_execute")
        def _log(conn, cursor, statement, parameters, context, executemany):
            self.statements.append(statement)

    async def asyncTearDown(self):
        await self.engine.dispose()

    async def counts(self):
        async with self.sf() as s:
            return [(await s.execute(text(f"select count(*) from {t}"))).scalar()
                    for t in ("production_decisions", "outcomes", "ai_activity")]

    async def test_provider_loads_and_evaluator_runs_without_writes(self):
        before = await self.counts()
        self.statements.clear()
        r = await evaluate_from(SqlReadOnlyProvider(self.sf, assume_utc_naive=True), policy=POLICY)
        self.assertEqual(await self.counts(), before)                              # row counts identical
        self.assertTrue(self.statements)
        for st in self.statements:                                                 # every statement is a plain SELECT
            self.assertTrue(st.lstrip().upper().startswith("SELECT"), st[:60])
            self.assertNotRegex(st.upper(), r"\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE)\b")
        self.assertEqual((r.decisions, r.outcomes, r.interruptions, r.chats), (2, 3, 1, 1))
        c = rel(r)
        self.assertEqual((c["ATTRIBUTED"], c["AMBIGUOUS"], c["NOT_ATTRIBUTED"]), (2, 1, 0))
        by = {x.outcome_id: x for x in r.results}
        self.assertEqual(by["telegram:5:1"].decision_id, "pd_aaa")                 # before D_bbb: unique candidate
        self.assertEqual(by["postback:5:deposit_success:e1"].method, M.DIRECT)
        self.assertEqual(by["telegram:5:2"].relationship, R.AMBIGUOUS)             # after D_aaa and D_bbb; the +30m follow-up is later
        self.assertEqual(r.integrity_checked, 3)

    async def test_naive_timestamps_unreadable_without_assume_utc(self):
        r = await evaluate_from(SqlReadOnlyProvider(self.sf, assume_utc_naive=False), policy=POLICY)
        self.assertEqual(r.decisions, 0)                                           # sqlite naive times are not silently converted
        self.assertEqual(dict(r.unreadable)["decisions"], 2)

    async def test_corrupt_outcome_row_is_counted_not_hidden(self):
        async with self.engine.begin() as c:
            await c.execute(text("UPDATE outcomes SET outcome_type='LLM_GUESS' WHERE outcome_id='telegram:5:1'"))
        r = await evaluate_from(SqlReadOnlyProvider(self.sf, assume_utc_naive=True), policy=POLICY)
        self.assertEqual((r.outcomes, dict(r.unreadable)["outcomes"]), (2, 1))

    async def test_missing_activity_table_is_reported(self):
        async with self.engine.begin() as c:
            await c.execute(text("DROP TABLE ai_activity"))
        r = await evaluate_from(SqlReadOnlyProvider(self.sf, assume_utc_naive=True), policy=POLICY)
        self.assertEqual(r.interruptions, 0)
        self.assertTrue(any(n.startswith("interruptions_unavailable") for n in r.notes))

    async def test_postgres_session_is_read_only_at_db_level(self):
        self.assertEqual(read_only_sql("postgresql"), "SET TRANSACTION READ ONLY")
        self.assertIsNone(read_only_sql("sqlite"))

    async def test_deterministic_repeat(self):
        p = SqlReadOnlyProvider(self.sf, assume_utc_naive=True)
        a, b = await evaluate_from(p, policy=POLICY), await evaluate_from(p, policy=POLICY)
        self.assertEqual(a, b)


class SafetyTests(unittest.TestCase):
    PURE = ROOT / "ares_attribution" / "evaluator.py"
    PROVIDER = ROOT / "ares_attribution" / "readonly_provider.py"
    BANNED = ("main", "fastapi", "starlette", "telethon", "asyncio", "aiohttp", "httpx", "requests", "socket", "urllib",
              "pickle", "os", "subprocess", "random", "time", "openai", "anthropic", "ares_decisions", "ares_shadow",
              "ares_osint", "scout", "client_state", "language_layer", "ares_programs", "sqlalchemy")

    def _imports(self, path):
        out = []
        for n in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            out += ([a.name for a in n.names] if isinstance(n, ast.Import) else [n.module or ""] if isinstance(n, ast.ImportFrom) else [])
        return out

    def test_evaluator_is_pure_no_sql_no_clock(self):
        for m in self._imports(self.PURE):
            self.assertNotIn(m.split(".")[0], self.BANNED, m)
            self.assertNotIn(m, {"ares_outcomes.repository", "ares_outcomes.store", "ares_outcomes.capture",
                                 "ares_outcomes.joiner", "ares_decisions.recorder"}, m)
        src = self.PURE.read_text(encoding="utf-8")
        for n in ast.walk(ast.parse(src)):
            if isinstance(n, ast.Call):
                fn = n.func
                name = fn.id if isinstance(fn, ast.Name) else fn.attr if isinstance(fn, ast.Attribute) else ""
                self.assertNotIn(name, {"now", "utcnow", "execute", "commit", "add", "open", "eval", "exec"}, name)
        for w in ("select ", "insert into", "update ", "delete from"):
            self.assertNotIn(w, src.lower().split('"""')[2] if src.count('"""') >= 2 else src.lower(), w)

    def test_provider_is_select_only(self):
        for m in self._imports(self.PROVIDER):
            top = m.split(".")[0]
            self.assertNotIn(top, set(self.BANNED) - {"sqlalchemy"}, m)
            self.assertNotIn(m, {"ares_outcomes.repository", "ares_outcomes.store", "ares_outcomes.capture",
                                 "ares_outcomes.migrate", "ares_decisions.recorder", "ares_decisions.store"}, m)
        tree = ast.parse(self.PROVIDER.read_text(encoding="utf-8"))
        for n in ast.walk(tree):
            if isinstance(n, ast.Call):
                fn = n.func
                name = fn.id if isinstance(fn, ast.Name) else fn.attr if isinstance(fn, ast.Attribute) else ""
                self.assertNotIn(name, {"insert", "update", "delete", "commit", "add", "merge", "create_all", "drop_all",
                                        "flush", "now", "utcnow"}, name)
        consts = [n.value for n in ast.walk(tree) if isinstance(n, ast.Constant) and isinstance(n.value, str)]
        for c in consts:
            self.assertNotRegex(c.upper(), r"\b(INSERT INTO|UPDATE |DELETE FROM|DROP TABLE|ALTER TABLE|CREATE TABLE)\b")

    def test_contract_layer_stays_db_free_and_not_wired(self):
        import subprocess
        import sys
        code = ("import sys, ares_attribution, ares_attribution.evaluator;"
                "sys.exit(1 if any(m in sys.modules for m in ('sqlalchemy','asyncio','ares_decisions','main')) else 0)")
        r = subprocess.run([sys.executable, "-c", code], cwd=str(ROOT), capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        prod = [ROOT / n for n in ("main.py", "client_state.py", "scout.py", "run.py")]
        for d in ("ares_decisions", "ares_shadow", "ares_osint", "ares_evidence", "ares_outcomes", "ares_programs"):
            prod += list((ROOT / d).rglob("*.py"))
        for f in prod:
            if f.exists():
                self.assertNotIn("ares_attribution", f.read_text(encoding="utf-8"), str(f))


if __name__ == "__main__":
    unittest.main()
