import ast
import asyncio
import dataclasses
import json
import os
import re
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import httpx
from fastapi import FastAPI, HTTPException, Request
from sqlalchemy import text
from sqlalchemy.dialects import postgresql
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

from ares_attribution.rules_v2 import BoundaryRef
from ares_decisions import migrate as dec_migrate
from ares_outcomes import migrate as out_migrate
from ares_outcomes.contracts import Outcome
from ares_response_boundary import migrate as rb_migrate
from ares_uplift import action_mapping as mapping_mod, actions as actions_mod, capture, migrate, store
from ares_uplift.activation import CONFIRMATION, ActivationError, request_enable, replay
from ares_uplift.adapter import ActionSelection, select_action
from ares_uplift.api import build_router
from ares_uplift.contract import (ActivationEvent, ActivationState as S, DataQuality as Q, EstimateStatus as E, ShadowRecord,
                                  UpliftEstimate, UpliftEvaluation, evaluation_id_for, make_shadow_id)
from ares_uplift.evaluator import UpliftData
from ares_uplift.features import FEATURE_VERSION
from ares_uplift.gates import KILL_SWITCH_ENV, Gate, GateReport
from ares_uplift.policy import DEFAULT_POLICY, POLICY_V1
from ares_uplift.repository import (ActivationRepository, EvaluationRepository, ShadowRepository, UpliftConflict, UpliftCorrupt,
                                    UpliftStoreError)
from ares_uplift.service import UpliftService

ROOT = Path(__file__).resolve().parents[2]
T0 = datetime(2026, 10, 2, 12, 0, tzinfo=timezone.utc)
SEC, MIN, H = timedelta(seconds=1), timedelta(minutes=1), timedelta(hours=1)
H_ADMIN = {"X-Admin-Token": "good"}


def clock_at(t):
    return lambda: t


async def fake_require_admin(request: Request):
    if request.headers.get("X-Admin-Token", "") != "good":
        raise HTTPException(status_code=401, detail="Missing token")
    return "good"


def evaluation(quality=Q.EXPERIMENTAL, estimates=(), ts=T0, policy_version=DEFAULT_POLICY.policy_version, integrity=None, leads=500):
    m = dict(unique_leads=leads, decisions=900, response_boundaries=800, outcomes=300, attributed_outcomes=120, actions=3,
             eligible_samples=400, control_samples=0, treatment_samples=400)
    cov = dict(response_boundary_coverage=0.9, response_boundary_coverage_since_capture=0.95, attribution_coverage=0.4)
    integ = integrity or dict(boundary_violations=0, attribution_integrity_errors=0, leakage_violations=0)
    eid = evaluation_id_for("estimator.v1", FEATURE_VERSION, policy_version, "ds_x", ts.isoformat(), quality.value, 400, "CONTROL_UNAVAILABLE", m, (), tuple(estimates))
    return UpliftEvaluation(eid, "estimator.v1", FEATURE_VERSION, policy_version, "ds_x", ts, quality, 400, "CONTROL_UNAVAILABLE", m, cov, integ, (), tuple(estimates), {}, False)


def good_estimate(action="ASK_QUESTION", value=0.2):
    return UpliftEstimate(action, E.ESTIMATED, value, 40, 40, Q.EXPERIMENTAL, "observed_rate_difference_vs_randomized_control")


class FakeProvider:
    def __init__(self, data):
        self.data, self.calls = data, 0

    async def load(self):
        self.calls += 1
        return self.data


def synthetic_ready_data(n_leads=500):
    """SYNTHETIC unit-test fixture (never production data): n_leads chats with the `safety` / `other_platform` triggers, sent boundaries, some outcomes."""
    decs, bs, outs = [], [], []
    for i in range(n_leads):
        at = T0 + i * MIN
        decs.append({"decision_id": f"pd_{i:04d}", "chat_id": 1000 + i, "created_at": at, "regime": "casual",
                     "trigger": "safety" if i % 2 == 0 else "other_platform",
                     "state": {"stage": "new", "intent": "question", "sentiment": 0.7, "region": "MX", "messages_count": 3}})
        bs.append(BoundaryRef(f"rb_{i:04d}", f"pd_{i:04d}", 1000 + i, at + 14 * SEC, "SENT", True, 0, 1))
        if i % 4 == 0:
            outs.append(Outcome(outcome_id=f"o{i}", decision_id=None, chat_id=1000 + i, observed_at=at + 10 * MIN, outcome_type="CONTINUED",
                                value=None, confidence=None, source="TELEGRAM_EVENT", metadata={}))
    return UpliftData(tuple(decs), tuple(bs), tuple(outs), (), unique_leads=n_leads, decisions_total=n_leads, boundaries_sent_total=n_leads,
                      outcomes_total=len(outs))


class Base(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.engine = create_async_engine("sqlite+aiosqlite://", poolclass=StaticPool)
        for m in (dec_migrate, out_migrate, rb_migrate, migrate):
            await m.ensure_schema(self.engine)
        async with self.engine.begin() as c:
            await c.execute(text("CREATE TABLE ai_activity (id integer primary key, user_id bigint, event_type text, created_at timestamp)"))
        self.sf = async_sessionmaker(self.engine, expire_on_commit=False)

    async def asyncTearDown(self):
        await self.engine.dispose()

    async def scalar(self, sql):
        async with self.sf() as s:
            return (await s.execute(text(sql))).scalar()

    def svc(self, data=None, now=T0 + 3 * H, env=None):
        from ares_uplift.provider import SqlUpliftProvider
        provider = FakeProvider(data) if data is not None else SqlUpliftProvider(self.sf, assume_utc_naive=True)
        return UpliftService(self.sf, clock=clock_at(now), provider=provider, env=env or {})


class MigrationAndRepositoryTests(Base):
    async def test_migration_sql_is_additive_isolated_and_reversible(self):
        pg = postgresql.dialect()
        plan = migrate.plan(pg)
        sql = " ".join(plan)
        for t in store.TABLES:
            self.assertIn(f"CREATE TABLE IF NOT EXISTS {t}", sql)
            self.assertIn(f"BEFORE UPDATE ON {t}", sql)                        # PostgreSQL UPDATE protection on every table
            self.assertIn(f"'{t} is immutable'", sql)
        self.assertIn("uq_uplift_shadow_decision_id", sql)
        self.assertNotRegex(sql.upper(), r"ALTER TABLE|PRODUCTION_DECISIONS|DECISION_EVIDENCE|OUTCOMES\b|RESPONSE_BOUNDARIES|PARTNER_PROGRAMS")
        self.assertEqual(plan, migrate.plan(pg))
        rb = migrate.rollback_plan(pg)
        self.assertEqual([x for x in rb if x.startswith("DROP TABLE")], [f"DROP TABLE IF EXISTS {t}" for t in store.TABLES])
        self.assertEqual(set(store.metadata.tables), set(store.TABLES))
        await migrate.ensure_schema(self.engine)
        await migrate.ensure_schema(self.engine)
        await migrate.rollback_schema(self.engine)
        self.assertEqual(await self.scalar("SELECT count(*) FROM sqlite_master WHERE name LIKE 'uplift_%'"), 0)
        self.assertEqual(await self.scalar("SELECT count(*) FROM sqlite_master WHERE name='outcomes'"), 1)   # other tables untouched

    async def test_not_applied_automatically(self):
        for p in ("repository.py", "service.py", "api.py", "capture.py", "adapter.py", "evaluator.py", "provider.py", "store.py"):
            tree = ast.parse((ROOT / "ares_uplift" / p).read_text(encoding="utf-8"))
            for n in ast.walk(tree):
                if isinstance(n, (ast.Import, ast.ImportFrom)):
                    names = [a.name for a in n.names] + [getattr(n, "module", None) or ""]
                    self.assertFalse(any(x.endswith("migrate") for x in names), p)
                if isinstance(n, ast.Call):
                    f = n.func
                    nm = f.id if isinstance(f, ast.Name) else f.attr if isinstance(f, ast.Attribute) else ""
                    self.assertNotIn(nm, {"create_all", "drop_all"}, p)

    async def test_evaluation_repository(self):
        repo, e = EvaluationRepository(self.sf), evaluation()
        self.assertIsNone(await repo.latest())
        self.assertTrue(await repo.save(e))
        self.assertFalse(await repo.save(e))
        self.assertEqual(await repo.get(e.evaluation_id), e)
        newer = evaluation(ts=T0 + H)
        await repo.save(newer)
        self.assertEqual((await repo.latest()).evaluation_id, newer.evaluation_id)
        with self.assertRaises(UpliftConflict):
            await repo.save(dataclasses.replace(e, missing_signals={"x": 1}))
        for bad in (None, e.to_dict()):
            with self.assertRaises(TypeError):
                await repo.save(bad)
        for setter in ("data_quality='CAUSAL_READY'", "payload='nope'", "policy_version='x'"):
            await self.sf().__aenter__() if False else None
            async with self.sf() as s:
                await s.execute(text(f"UPDATE uplift_evaluations SET {setter} WHERE evaluation_id=:i"), {"i": e.evaluation_id})
                await s.commit()
            with self.assertRaises(UpliftCorrupt, msg=setter):
                await repo.get(e.evaluation_id)
            async with self.sf() as s:                                           # restore for the next case
                await s.execute(text("DELETE FROM uplift_evaluations"))
                await s.commit()
            await repo.save(e)

    async def test_activation_repository_append_only(self):
        repo = ActivationRepository(self.sf)
        ev, _ = request_enable([], changed_by="admin", confirmation=CONFIRMATION, report=GateReport((Gate("g", True, "d"),), False), policy=POLICY_V1, now=T0)
        self.assertEqual(await repo.list_events(), ())
        self.assertTrue(await repo.append(ev))
        self.assertFalse(await repo.append(ev))
        self.assertEqual(await repo.list_events(), (ev,))
        self.assertEqual({n for n in dir(ActivationRepository) if not n.startswith("_")}, {"append", "list_events", "table", "id_col", "codec"})
        async with self.sf() as s:
            await s.execute(text("UPDATE uplift_activation_events SET new_state='OFF'"))
            await s.commit()
        with self.assertRaises(UpliftCorrupt):
            await repo.list_events()

    async def test_shadow_repository_unique_per_decision(self):
        repo = ShadowRepository(self.sf)
        rec = ShadowRecord(make_shadow_id("pd_1", "p", "e", "f"), "pd_1", 5, T0, {"stage": "START"}, None, None, None, None, Q.INSUFFICIENT_DATA, "p", "e", "f", None, "no_evaluation")
        self.assertTrue(await repo.save(rec))
        self.assertFalse(await repo.save(rec))
        self.assertEqual(await repo.get_by_decision_id("pd_1"), rec)
        self.assertEqual(await repo.count(), 1)
        other = dataclasses.replace(rec, computed_at=T0 + H)
        with self.assertRaises(UpliftConflict):
            await repo.save(other)
        with self.assertRaises(ContractErrorType):
            ShadowRecord(make_shadow_id("pd_2", "p", "e", "f"), "pd_2", 5, T0, {}, None, "ASK_QUESTION", None, None, Q.OBSERVATIONAL, "p", "e", "f", None, "r")  # action without uplift


from ares_evidence.contracts import ContractError as ContractErrorType


class ServiceStatusAndActivationTests(Base):
    async def test_status_on_real_empty_schema_is_off_locked_and_writes_nothing(self):
        s = self.svc()
        st = await s.status()
        self.assertEqual((st["status"], st["locked"], st["unique_leads"], st["leads_required"]), ("OFF", True, 0, 500))
        self.assertEqual((st["enable_button_enabled"], st["disable_button_enabled"], st["kill_switch"], st["influence_possible"]), (False, False, False, False))
        self.assertEqual(st["influence_reason"], "kill_switch_off")
        self.assertEqual((st["data_quality"], st["policy"], st["estimator"], st["activation_storage"]), ("INSUFFICIENT_DATA", "uplift-policy.v2", "estimator.v1", "ready"))
        self.assertIn("unique_leads", st["missing_gates"])
        self.assertEqual(st["confirm_phrase"], "ENABLE UPLIFT")
        self.assertEqual(st["shadow"], {"flag": False, "table_ready": True, "records": 0})
        for k in ("decisions", "outcomes", "attributed_outcomes", "eligible_samples", "control_samples", "treatment_samples", "evaluated_at",
                  "response_boundary_coverage_pct", "attribution_coverage_pct", "conversion_by_action", "uplift_estimates", "missing_signals"):
            self.assertIn(k, st)
        self.assertEqual(await self.scalar("SELECT (SELECT count(*) FROM uplift_activation_events)+(SELECT count(*) FROM uplift_evaluations)+(SELECT count(*) FROM uplift_shadow)"), 0)
        json.dumps(st)

    async def test_status_without_uplift_tables_reports_not_migrated(self):
        await migrate.rollback_schema(self.engine)
        st = await self.svc().status()
        self.assertEqual((st["status"], st["activation_storage"], st["enable_button_enabled"]), ("OFF", "not_migrated", False))
        self.assertIn("activation_storage", st["missing_gates"])
        self.assertEqual(st["shadow"]["table_ready"], False)
        with self.assertRaises(ActivationError) as cm:
            await self.svc().enable("admin", CONFIRMATION)
        self.assertEqual(cm.exception.code, "activation_storage_unavailable")

    async def test_below_500_enable_is_blocked_and_recorded(self):
        s = self.svc(synthetic_ready_data(499))
        st = await s.status()
        self.assertEqual((st["status"], st["unique_leads"], st["enable_button_enabled"]), ("OFF", 499, False))
        res = await s.enable("admin", CONFIRMATION)
        self.assertEqual(res["state"], "BLOCKED")
        self.assertIn("unique_leads", res["missing_gates"])
        self.assertEqual(await self.scalar("SELECT new_state FROM uplift_activation_events"), "BLOCKED")
        st = await s.status()
        self.assertNotEqual(st["status"], "ACTIVE")
        self.assertFalse(st["influence_possible"])

    async def test_missing_outcomes_attribution_variation_or_failed_evaluator_block(self):
        base = synthetic_ready_data(500)
        cases = {"outcome_pipeline_operational": dataclasses.replace(base, outcomes=(), outcomes_total=0),
                 "eligible_outcomes_nonzero": dataclasses.replace(base, boundaries=(), boundaries_sent_total=0),
                 "offline_evaluator": dataclasses.replace(base, decisions=base.decisions[:5], boundaries=base.boundaries[:5])}
        for gate, data in cases.items():
            st = await self.svc(data).status()
            self.assertIn(gate, st["missing_gates"], gate)
            self.assertFalse(st["enable_button_enabled"], gate)
        # the SHIPPED mapping has one sample-capable action (BUILD_TRUST via the safety trigger): variation cannot be met
        st = await self.svc(base, now=T0 + 48 * H).status()
        self.assertIn("action_variation", st["missing_gates"])
        self.assertEqual(st["status"], "OFF")
        self.assertEqual({a["action_id"] for a in st["conversion_by_action"]}, {"BUILD_TRUST"})        # other_platform stays AMBIGUOUS

    async def test_all_gates_pass_ready_then_manual_enable_active_then_disable(self):
        patched = tuple(mapping_mod._m(mapping_mod.LEDGER, "trigger:other_platform", "ASK_QUESTION", "test_only_behaviour", "test")
                        if r.key == "trigger:other_platform" else r for r in mapping_mod.RULES_V2)
        with mock.patch.object(mapping_mod, "RULES_V2", patched):                  # test-only: a second mapped sample-capable action
            late = T0 + 48 * H                                                       # every 12h window is closed by then
            s = self.svc(synthetic_ready_data(500), now=late)
            st = await s.status()
            self.assertEqual((st["unique_leads"], st["missing_gates"], st["status"]), (500, [], "READY"))   # exactly 500 passes
            self.assertEqual((st["enable_button_enabled"], st["disable_button_enabled"], st["locked"]), (True, False, False))
            self.assertEqual(await self.scalar("SELECT count(*) FROM uplift_activation_events"), 0)         # READY is never stored / automatic
            self.assertEqual((await s.status())["status"], "READY")
            with self.assertRaises(ActivationError) as cm:
                await s.enable("admin", "yes please")
            self.assertEqual(cm.exception.code, "confirmation_required")
            res = await s.enable("admin", CONFIRMATION)
            self.assertEqual(res["state"], "ACTIVE")
            st = await s.status()
            self.assertEqual((st["status"], st["stored_state"], st["enable_button_enabled"], st["disable_button_enabled"]), ("ACTIVE", "ACTIVE", False, True))
            self.assertFalse(st["influence_possible"])                              # kill switch off -> no influence even though ACTIVE
            self.assertEqual(st["influence_reason"], "kill_switch_off")
            # kill switch ON but only observational data: still physically closed
            on = self.svc(synthetic_ready_data(500), now=late, env={KILL_SWITCH_ENV: "true"})
            st = await on.status()
            self.assertEqual((st["status"], st["kill_switch"], st["influence_possible"], st["influence_reason"]),
                             ("ACTIVE", True, False, "data_quality_below_production_bar"))
            dis = await s.disable("admin")
            self.assertEqual(dis["state"], "OFF")
            st = await s.status()
            self.assertEqual((st["status"], st["influence_possible"]), ("READY", False))
            self.assertEqual(await self.scalar("SELECT count(*) FROM uplift_activation_events"), 2)
            with self.assertRaises(ActivationError):
                await s.disable("admin")

    async def test_corrupt_activation_state_is_blocked_and_unchangeable(self):
        s = self.svc(synthetic_ready_data(500))
        async with self.engine.begin() as c:
            await c.execute(text("INSERT INTO uplift_activation_events VALUES ('ua_bad','OFF','ACTIVE','admin',:t,'uplift-policy.v1','uplift_activation.v1','{}')"), {"t": T0.replace(tzinfo=None)})
        st = await s.status()
        self.assertEqual((st["status"], st["activation_storage"], st["enable_button_enabled"], st["influence_possible"]), ("BLOCKED", "corrupt", False, False))
        for fn in (s.enable("admin", CONFIRMATION), s.disable("admin")):
            with self.assertRaises(ActivationError) as cm:
                await fn
            self.assertEqual(cm.exception.code, "activation_state_corrupt")

    async def test_evaluate_and_store_appends_one_snapshot_idempotently(self):
        s = self.svc()
        e, stored = await s.evaluate_and_store()
        self.assertTrue(stored)
        self.assertEqual(await self.scalar("SELECT count(*) FROM uplift_evaluations"), 1)
        await s.evaluate_and_store()
        self.assertEqual(await self.scalar("SELECT count(*) FROM uplift_evaluations"), 1)         # same data + same timestamp -> same id
        self.assertEqual((await s.status())["last_stored_evaluation"], e.evaluation_timestamp.isoformat())


class ApiSecurityTests(Base):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.audits = []

        async def audit(action, ip=None, details=None, user_id=None):
            self.audits.append((action, details))
        self.router = build_router(fake_require_admin, self.sf, audit, service=self.svc(synthetic_ready_data(10)))
        app = FastAPI()
        app.include_router(self.router)
        self.c = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t")

    async def asyncTearDown(self):
        await self.c.aclose()
        await super().asyncTearDown()

    async def test_every_route_requires_admin(self):
        self.assertEqual([d.dependency for d in self.router.dependencies], [fake_require_admin])
        routes = [(r.path, sorted(r.methods - {"HEAD", "OPTIONS"})) for r in self.router.routes]
        self.assertEqual(sorted(p for p, _ in routes), ["/api/uplift/disable", "/api/uplift/enable", "/api/uplift/evaluate", "/api/uplift/status"])
        for path, methods in routes:
            for m in methods:
                for headers in ({}, {"X-Admin-Token": "bad"}, {"X-Admin-Token": "GOOD"}, {"Authorization": "Bearer good"}, {"X-Admin": "good"},
                                {"X-Admin-Token": "good' OR '1'='1"}):
                    r = await self.c.request(m, path, json={"confirm": CONFIRMATION}, headers=headers)
                    self.assertEqual(r.status_code, 401, (m, path, headers))
        self.assertEqual(self.audits, [])
        self.assertEqual(await self.scalar("SELECT count(*) FROM uplift_activation_events"), 0)

    async def test_status_and_authenticated_flow(self):
        r = await self.c.get("/api/uplift/status", headers=H_ADMIN)
        self.assertEqual(r.status_code, 200)
        d = r.json()
        self.assertTrue(d["ok"])
        self.assertEqual((d["status"], d["unique_leads"], d["leads_required"], d["enable_button_enabled"]), ("OFF", 10, 500, False))
        r = await self.c.post("/api/uplift/evaluate", headers=H_ADMIN)
        self.assertEqual((r.status_code, r.json()["stored"]), (200, True))
        self.assertEqual(await self.scalar("SELECT count(*) FROM uplift_evaluations"), 1)

    async def test_enable_validation_and_blocked_flow(self):
        for payload in (None, [], "x"):
            r = await self.c.post("/api/uplift/enable", content=json.dumps(payload).encode(), headers={**H_ADMIN, "Content-Type": "application/json"})
            self.assertEqual(r.status_code, 400)
        r = await self.c.post("/api/uplift/enable", content=b"not json", headers={**H_ADMIN, "Content-Type": "application/json"})
        self.assertEqual(r.status_code, 400)
        for body in ({}, {"confirm": 1}, {"confirm": None}, {"confirm": "enable uplift"}, {"confirm": "ENABLE UPLIFT; DROP TABLE uplift_activation_events;--"},
                     {"confirm": "x' OR '1'='1"}, {"confirm": ["ENABLE UPLIFT"]}):
            r = await self.c.post("/api/uplift/enable", json=body, headers=H_ADMIN)
            self.assertEqual(r.status_code, 400, body)
        self.assertEqual(await self.scalar("SELECT count(*) FROM uplift_activation_events"), 0)       # nothing happened, table intact
        r = await self.c.post("/api/uplift/enable", json={"confirm": CONFIRMATION, "changed_by": "root", "state": "ACTIVE"}, headers=H_ADMIN)
        self.assertEqual(r.status_code, 409)                                                           # 10 leads: gates fail -> blocked
        self.assertEqual(r.json()["detail"]["error"], "activation_blocked")
        self.assertIn("unique_leads", r.json()["detail"]["missing_gates"])
        row = (await self.sf().__aenter__()) if False else None
        self.assertEqual(await self.scalar("SELECT changed_by FROM uplift_activation_events"), "admin")  # identity is not client-controlled
        self.assertEqual(await self.scalar("SELECT new_state FROM uplift_activation_events"), "BLOCKED")
        self.assertEqual([a for a, _ in self.audits], ["uplift_enable_blocked"])
        d = (await self.c.get("/api/uplift/status", headers=H_ADMIN)).json()
        self.assertNotEqual(d["status"], "ACTIVE")

    async def test_disable_when_not_active_is_conflict_and_storage_failure_is_503(self):
        r = await self.c.post("/api/uplift/disable", headers=H_ADMIN)
        self.assertEqual((r.status_code, r.json()["detail"]["error"]), (409, "not_active"))
        await migrate.rollback_schema(self.engine)
        r = await self.c.post("/api/uplift/enable", json={"confirm": CONFIRMATION}, headers=H_ADMIN)
        self.assertEqual((r.status_code, r.json()["detail"]["error"]), (503, "activation_storage_unavailable"))
        r = await self.c.get("/api/uplift/status", headers=H_ADMIN)
        self.assertEqual(r.status_code, 200)                                                           # status degrades, never crashes
        self.assertEqual(r.json()["activation_storage"], "not_migrated")

    async def test_api_cannot_turn_the_kill_switch_on(self):
        src = (ROOT / "ares_uplift" / "api.py").read_text(encoding="utf-8")
        self.assertNotIn("os.environ[", src)
        self.assertNotIn("putenv", src)
        self.assertNotIn("setdefault", src)
        before = os.environ.get(KILL_SWITCH_ENV)
        await self.c.post("/api/uplift/enable", json={"confirm": CONFIRMATION}, headers=H_ADMIN)
        self.assertEqual(os.environ.get(KILL_SWITCH_ENV), before)


class ShadowCaptureTests(Base):
    def decision(self, i=1, regime="casual", trigger="safety"):
        return SimpleNamespace(decision_id=f"pd_{i}", chat_id=5, created_at=T0, regime=regime, trigger=trigger,
                               client_state_snapshot={"stage": "new", "intent": "question", "sentiment": 0.7, "region": "MX", "messages_count": 2})

    async def drain(self):
        while capture._tasks:
            await asyncio.gather(*list(capture._tasks), return_exceptions=True)

    async def asyncSetUp(self):
        await super().asyncSetUp()
        capture._state.update(fails=0, paused_until=0.0)
        self.env = mock.patch.dict(os.environ, {})
        self.env.start()
        os.environ.pop("ARES_UPLIFT_SHADOW_ENABLED", None)

    async def asyncTearDown(self):
        self.env.stop()
        await super().asyncTearDown()

    async def test_flag_off_is_a_noop(self):
        self.assertFalse(capture.schedule_shadow(self.decision(), self.sf, clock_at(T0)))
        await self.drain()
        self.assertEqual(await self.scalar("SELECT count(*) FROM uplift_shadow"), 0)

    async def test_flag_on_without_evaluation_records_none_with_reason(self):
        with mock.patch.dict(os.environ, {"ARES_UPLIFT_SHADOW_ENABLED": "true"}):
            self.assertTrue(capture.schedule_shadow(self.decision(), self.sf, clock_at(T0 + H)))
            await self.drain()
        rec = await ShadowRepository(self.sf).get_by_decision_id("pd_1")
        self.assertEqual((rec.recommended_action, rec.alternative_action, rec.estimated_uplift, rec.reason, rec.action_taken),
                         (None, None, None, "no_evaluation", "BUILD_TRUST"))
        self.assertEqual((rec.data_quality, rec.policy_version, rec.estimator_version, rec.feature_version, rec.computed_at),
                         (Q.INSUFFICIENT_DATA, "uplift-policy.v2", "estimator.v1", "features.v1", T0 + H))
        self.assertEqual({k for k in rec.features} - {"fingerprint"}, {"stage", "intent", "sentiment", "region", "messages"})

    async def test_flag_on_with_stored_evaluation_records_recommendation_and_is_idempotent(self):
        await EvaluationRepository(self.sf).save(evaluation(Q.EXPERIMENTAL, [good_estimate("ASK_QUESTION", 0.2), good_estimate("BUILD_TRUST", 0.1)], ts=T0))
        with mock.patch.dict(os.environ, {"ARES_UPLIFT_SHADOW_ENABLED": "true"}):
            capture.schedule_shadow(self.decision(), self.sf, clock_at(T0 + H))
            await self.drain()
            capture.schedule_shadow(self.decision(), self.sf, clock_at(T0 + H))
            await self.drain()
        rec = await ShadowRepository(self.sf).get_by_decision_id("pd_1")
        self.assertEqual((rec.recommended_action, rec.alternative_action, rec.estimated_uplift, rec.reason), ("ASK_QUESTION", "BUILD_TRUST", 0.2, "positive_estimated_uplift"))
        self.assertEqual(await self.scalar("SELECT count(*) FROM uplift_shadow"), 1)

    async def test_failures_never_raise_or_touch_anything_else(self):
        class Boom:
            def __call__(self):
                raise RuntimeError("db down")
        with mock.patch.dict(os.environ, {"ARES_UPLIFT_SHADOW_ENABLED": "true"}), self.assertLogs("ares_uplift", level="ERROR") as lg:
            self.assertTrue(capture.schedule_shadow(self.decision(), Boom(), clock_at(T0)))
            await self.drain()
            self.assertEqual(capture._state["fails"], 1)
            for bad in (None, SimpleNamespace(), object()):
                self.assertIsInstance(capture.schedule_shadow(bad, self.sf, clock_at(T0)), bool)
                await self.drain()
        self.assertNotIn("db down", " ".join(lg.output))
        async with self.engine.begin() as c:
            await c.execute(text("DROP TABLE uplift_shadow"))
        with mock.patch.dict(os.environ, {"ARES_UPLIFT_SHADOW_ENABLED": "true"}), self.assertLogs("ares_uplift", level="ERROR"):
            capture._state.update(fails=0, paused_until=0.0)
            for i in range(3):
                capture.schedule_shadow(self.decision(10 + i), self.sf, clock_at(T0))
                await self.drain()
            self.assertGreater(capture._state["paused_until"], 0)                       # breaker opens, production unaffected
            self.assertFalse(capture.schedule_shadow(self.decision(99), self.sf, clock_at(T0)))

    async def test_shadow_never_imports_or_touches_reply_machinery(self):
        src = (ROOT / "ares_uplift" / "capture.py").read_text(encoding="utf-8")
        tree = ast.parse(src)
        mods = {(a.name if isinstance(n, ast.Import) else n.module or "") for n in ast.walk(tree) if isinstance(n, (ast.Import, ast.ImportFrom)) for a in (n.names if isinstance(n, ast.Import) else [n])}
        self.assertFalse({m.split(".")[0] for m in mods} & {"main", "telethon", "requests", "httpx", "openai", "anthropic", "ares_shadow", "ares_osint"})
        for w in ("send_humanized", "generate_ai_reply", "select_ai_route", "event.reply", "client."):
            self.assertNotIn(w, src)
        dec = self.decision()
        before = dataclasses.asdict(dec) if dataclasses.is_dataclass(dec) else dict(vars(dec))
        capture.build_shadow_record(dec, None, now=T0)
        self.assertEqual(dict(vars(dec)), before)                                       # the decision object is only read


class AdapterTests(Base):
    CTX = {"decision_id": "pd_9", "chat_id": 5, "created_at": T0 + 2 * H, "state": {"stage": "new", "intent": "question"}}
    NOW = T0 + 2 * H

    async def activate(self, events_ok=True):
        ev, _ = request_enable([], changed_by="admin", confirmation=CONFIRMATION, report=GateReport((Gate("g", True, "d"),), False), policy=DEFAULT_POLICY, now=T0)
        await ActivationRepository(self.sf).append(ev)

    async def seed(self, **kw):
        await EvaluationRepository(self.sf).save(evaluation(**{"quality": Q.EXPERIMENTAL, "estimates": [good_estimate()], **kw}))

    async def select(self, env=None, **kw):
        return await select_action(self.sf, self.CTX, clock=clock_at(self.NOW), env={KILL_SWITCH_ENV: "true"} if env is None else env, **kw)

    async def test_kill_switch_off_means_no_db_access_and_no_influence(self):
        class Forbidden:
            def __call__(self):
                raise AssertionError("DB must not be touched while the kill switch is off")
        self.assertIsNone(await select_action(Forbidden(), self.CTX, clock=clock_at(self.NOW), env={}))
        self.assertIsNone(await select_action(Forbidden(), self.CTX, clock=clock_at(self.NOW), env={KILL_SWITCH_ENV: "false"}))
        await self.activate()
        await self.seed()
        self.assertIsNone(await self.select(env={KILL_SWITCH_ENV: "false"}))                # ACTIVE + perfect evaluation + switch off

    async def test_all_conditions_required_then_registered_action_only(self):
        self.assertIsNone(await self.select())                                              # nothing stored: fallback
        await self.seed()
        self.assertIsNone(await self.select())                                              # not activated
        await self.activate()
        sel = await self.select()
        self.assertIsInstance(sel, ActionSelection)
        self.assertEqual((sel.action_id, sel.policy_version, sel.estimated_uplift), ("ASK_QUESTION", "uplift-policy.v2", 0.2))
        self.assertIn(sel.action_id, actions_mod.DEFAULT_REGISTRY)

    async def test_each_failure_falls_back_to_none(self):
        await self.activate()
        await self.seed(quality=Q.OBSERVATIONAL)
        self.assertIsNone(await self.select())                                              # below the production bar
        for kw in (dict(policy=dataclasses.replace(DEFAULT_POLICY, min_samples_per_arm=29)),):
            await self.seed()
            self.assertIsNone(await self.select(**kw))                                      # policy not locked
        async with self.sf() as s:
            await s.execute(text("DELETE FROM uplift_evaluations"))
            await s.commit()
        await self.seed(ts=T0 - timedelta(days=30))
        self.assertIsNone(await self.select())                                              # stale evaluation
        async with self.sf() as s:
            await s.execute(text("DELETE FROM uplift_evaluations"))
            await s.commit()
        await self.seed(policy_version="uplift-policy.v0")
        self.assertIsNone(await self.select())                                              # stale policy
        async with self.sf() as s:
            await s.execute(text("DELETE FROM uplift_evaluations"))
            await s.commit()
        await self.seed(estimates=[good_estimate("MAKE_THEM_PAY", 0.9)])
        self.assertIsNone(await self.select())                                              # unknown action
        async with self.sf() as s:
            await s.execute(text("DELETE FROM uplift_evaluations"))
            await s.commit()
        await self.seed(integrity=dict(boundary_violations=0, attribution_integrity_errors=1, leakage_violations=0))
        self.assertIsNone(await self.select())                                              # integrity failure
        self.assertIsNone(await select_action(self.sf, {"decision_id": "x"}, clock=clock_at(self.NOW), env={KILL_SWITCH_ENV: "true"}))   # malformed context

    async def test_disable_and_corrupt_state_remove_influence(self):
        await self.activate()
        await self.seed()
        self.assertIsNotNone(await self.select())
        svc = UpliftService(self.sf, clock=clock_at(self.NOW), provider=FakeProvider(synthetic_ready_data(500)), env={})
        await svc.disable("admin")                                                          # emergency disable
        self.assertIsNone(await self.select())
        async with self.engine.begin() as c:
            await c.execute(text("UPDATE uplift_activation_events SET new_state='ACTIVE'"))
        self.assertIsNone(await self.select())                                              # corrupt / inconsistent state: fallback

    async def test_missing_tables_fall_back(self):
        await migrate.rollback_schema(self.engine)
        self.assertIsNone(await self.select())

    async def test_adapter_is_not_wired_into_production(self):
        main_src = (ROOT / "main.py").read_text(encoding="utf-8")
        self.assertNotIn("select_action", main_src)
        self.assertNotIn("ares_uplift.adapter", main_src)
        for f in (ROOT / "ares_uplift").glob("*.py"):
            if f.name != "adapter.py":
                self.assertNotIn("select_action", f.read_text(encoding="utf-8"), f.name)


class ProductionSafetyTests(unittest.TestCase):
    MAIN = (ROOT / "main.py").read_text(encoding="utf-8")
    REC = (ROOT / "ares_decisions" / "recorder.py").read_text(encoding="utf-8")

    def test_default_flags_are_off(self):
        from ares_uplift.gates import kill_switch_on, shadow_enabled
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop(KILL_SWITCH_ENV, None)
            os.environ.pop("ARES_UPLIFT_SHADOW_ENABLED", None)
            self.assertFalse(kill_switch_on())
            self.assertFalse(shadow_enabled())
        env = (ROOT / ".env").read_text(encoding="utf-8") if (ROOT / ".env").exists() else ""
        self.assertNotIn("ARES_UPLIFT_ENABLED=true", env)                               # the kill switch is not set by this build

    def test_minimal_main_and_recorder_integration(self):
        self.assertEqual(self.MAIN.count("ares_uplift"), 1)                              # one import (router)
        self.assertIn("_uplift_router(require_admin, SessionLocal, audit_log)", self.MAIN)
        self.assertGreater(self.MAIN.index("_uplift_router(require_admin"), self.MAIN.index("async def require_admin"))
        self.assertEqual(self.REC.count("ares_uplift"), 1)
        self.assertEqual(self.REC.count("_uplift_shadow(decision, session_factory)"), 1)
        i, j = self.REC.index("_evidence_capture(decision, session_factory)"), self.REC.index("_uplift_shadow(decision, session_factory)")
        self.assertLess(i, j)
        self.assertLess(j, self.REC.index("return decision.decision_id", j))
        for forbidden in ("send_humanized", "generate_ai_reply"):
            self.assertNotIn("ares_uplift", self.MAIN[self.MAIN.index("async def " + forbidden):][:6000])

    def test_nothing_else_in_production_imports_uplift(self):
        hits = []
        for d in ("ares_decisions", "ares_shadow", "ares_osint", "ares_evidence", "ares_outcomes", "ares_programs", "ares_attribution",
                  "ares_response_boundary", "ares_prediction", "ares_state_delta"):
            for f in (ROOT / d).rglob("*.py"):
                if "ares_uplift" in f.read_text(encoding="utf-8"):
                    hits.append(str(f.relative_to(ROOT)))
        self.assertEqual(hits, ["ares_decisions/recorder.py"])
        for n in ("client_state.py", "scout.py", "run.py"):
            self.assertNotIn("ares_uplift", (ROOT / n).read_text(encoding="utf-8"))

    def test_uplift_layers_have_no_llm_network_or_main_import(self):
        banned = {"main", "telethon", "requests", "httpx", "aiohttp", "socket", "openai", "anthropic", "random", "pickle", "subprocess",
                  "ares_shadow", "ares_osint", "language_layer", "scout", "client_state"}
        for f in (ROOT / "ares_uplift").glob("*.py"):
            for n in ast.walk(ast.parse(f.read_text(encoding="utf-8"))):
                mods = ([a.name for a in n.names] if isinstance(n, ast.Import) else [n.module or ""] if isinstance(n, ast.ImportFrom) else [])
                for m in mods:
                    self.assertNotIn(m.split(".")[0], banned, f"{f.name}: {m}")
                if isinstance(n, ast.Call):
                    fn = n.func
                    nm = fn.id if isinstance(fn, ast.Name) else fn.attr if isinstance(fn, ast.Attribute) else ""
                    self.assertNotIn(nm, {"eval", "exec", "open", "uuid4"}, f"{f.name}:{nm}")

    def test_pure_layers_import_without_db_or_runtime(self):
        import subprocess
        import sys
        code = ("import sys, ares_uplift.contract, ares_uplift.actions, ares_uplift.features, ares_uplift.estimator, ares_uplift.policy, "
                "ares_uplift.gates, ares_uplift.activation, ares_uplift.evaluator, ares_prediction.evaluator, ares_state_delta, "
                "ares_attribution.rules_v2;"
                "bad=[m for m in ('main','sqlalchemy','fastapi','telethon','asyncio','requests','httpx','ares_decisions','ares_shadow',"
                "'ares_osint','ares_outcomes.repository') if m in sys.modules]; print(bad); sys.exit(1 if bad else 0)")
        r = subprocess.run([sys.executable, "-c", code], cwd=str(ROOT), capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)


if __name__ == "__main__":
    unittest.main()
