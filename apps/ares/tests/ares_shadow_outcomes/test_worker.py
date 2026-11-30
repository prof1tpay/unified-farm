import unittest
from datetime import datetime, timedelta, timezone

from sqlalchemy import select, update

from ares_outcomes.contracts import Outcome, OutcomeSource, OutcomeType
from ares_outcomes.repository import OutcomeRepository
from ares_outcomes.store import metadata as outcomes_md
from ares_shadow_outcomes import worker as W
from ares_shadow import store
from tests.ares_shadow.test_shadow import Base

T0 = datetime(2026, 1, 1, 12, tzinfo=timezone.utc)
WIN = 3600


def srow(did, chat=1, created=T0, msg=1):
    return {"decision_id": did, "chat_id": chat, "message_id": msg, "created_at": created, "state_snapshot": {},
            "candidate_actions": [], "chosen_action": "WAIT", "wait_baseline": {}, "decision_status": "x",
            "shadow_mode": True, "model_name": "m", "model_version": "1", "analyzer_version": "a",
            "code_version": "c", "dedup_key": "dk_" + did}


def oc(oid, at, chat=1, typ=OutcomeType.CONTINUED, did=None):
    return Outcome(oid, did, chat, at, typ, None, None, OutcomeSource.TELEGRAM_EVENT, {})


class TestOutcomeWorker(Base):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        async with self.engine.begin() as c:
            await c.run_sync(outcomes_md.create_all)
        self.repo = OutcomeRepository(self.sf)

    async def seed_cover(self):
        # capture demonstrably running before the decision (e.g. the triggering user message)
        await self.repo.save(oc("cover", T0 - timedelta(minutes=1), chat=999))

    async def row(self, did):
        async with self.sf() as s:
            return (await s.execute(select(store.shadow_decisions).where(store.shadow_decisions.c.decision_id == did))).mappings().one()

    async def run_w(self, minutes):
        return await W.run_once(self.sf, now=T0 + timedelta(minutes=minutes), window=WIN)

    async def test_observed_on_relevant_event(self):
        await self.seed_cover(); await store.save_decision(self.sf, srow("d1"))
        await self.repo.save(oc("e1", T0 + timedelta(minutes=5), typ=OutcomeType.DEPOSIT))
        st = await self.run_w(10)
        r = await self.row("d1")
        self.assertEqual(st["observed"], 1)
        self.assertEqual((r["outcome"], r["outcome_status"], r["outcome_ref"]), ("DEPOSIT", "observed", "e1"))
        self.assertEqual(r["outcome_attribution"], "temporal_chat_fallback")

    async def test_explicit_decision_id_attribution(self):
        await self.seed_cover(); await store.save_decision(self.sf, srow("pd_abc"))
        await self.repo.save(oc("e1", T0 + timedelta(minutes=5), did="pd_abc", typ=OutcomeType.PAYMENT_SUCCESS))
        await self.run_w(10)
        self.assertEqual((await self.row("pd_abc"))["outcome_attribution"], "explicitly_linked")

    async def test_pending_until_window_end_then_expired(self):
        await self.seed_cover(); await store.save_decision(self.sf, srow("d1"))
        st = await self.run_w(30)
        r = await self.row("d1")
        self.assertEqual(st["pending"], 1)
        self.assertIsNone(r["outcome_status"]); self.assertIsNone(r["outcome"])
        st = await self.run_w(61)
        r = await self.row("d1")
        self.assertEqual((st["expired"], r["outcome_status"], r["outcome"]), (1, "expired", None))

    async def test_outcome_after_window_or_before_decision_ignored(self):
        await self.seed_cover(); await store.save_decision(self.sf, srow("d1"))
        await self.repo.save(oc("early", T0 - timedelta(seconds=1)))
        await self.repo.save(oc("late", T0 + timedelta(minutes=61)))
        await self.run_w(90)
        r = await self.row("d1")
        self.assertEqual((r["outcome_status"], r["outcome"]), ("expired", None))

    async def test_set_once_never_overwritten(self):
        await self.seed_cover(); await store.save_decision(self.sf, srow("d1"))
        await self.repo.save(oc("e1", T0 + timedelta(minutes=5), typ=OutcomeType.CONTINUED))
        await self.run_w(10)
        await self.repo.save(oc("e2", T0 + timedelta(minutes=6), typ=OutcomeType.DEPOSIT))
        await self.run_w(20); await self.run_w(500)
        self.assertFalse(await store.record_outcome(self.sf, "d1", "DEPOSIT"))
        self.assertFalse(await store.close_outcome(self.sf, "d1", "expired"))
        r = await self.row("d1")
        self.assertEqual((r["outcome"], r["outcome_ref"], r["outcome_status"]), ("CONTINUED", "e1", "observed"))

    async def test_rerun_after_restart_is_idempotent(self):
        await self.seed_cover(); await store.save_decision(self.sf, srow("d1")); await store.save_decision(self.sf, srow("d2", msg=2, created=T0 - timedelta(hours=5)))
        await self.repo.save(oc("e1", T0 + timedelta(minutes=5)))
        a = await self.run_w(10)
        store._ready.clear()                         # "restart"
        b = await self.run_w(10)
        self.assertEqual(a["observed"], 1)
        self.assertEqual((b["observed"], b["expired"], b["unknown"]), (0, 0, 0))
        async with self.sf() as s:
            self.assertEqual(len((await s.execute(select(store.shadow_decisions))).all()), 2)
            self.assertEqual(len((await s.execute(select(outcomes_md.tables["outcomes"]))).all()), 2)

    async def test_nearest_decision_gets_fallback_outcome(self):
        await self.seed_cover()
        await store.save_decision(self.sf, srow("d1", msg=1)); await store.save_decision(self.sf, srow("d2", msg=2, created=T0 + timedelta(minutes=2)))
        await self.repo.save(oc("e1", T0 + timedelta(minutes=5)))
        await self.run_w(10)
        self.assertEqual((await self.row("d2"))["outcome_status"], "observed")
        self.assertIsNone((await self.row("d1"))["outcome_status"])

    async def test_no_data_is_unknown_not_false_outcome(self):
        # empty outcomes source: capture coverage unproven -> unknown, outcome stays NULL
        await store.save_decision(self.sf, srow("d1"))
        await self.run_w(90)
        r = await self.row("d1")
        self.assertEqual((r["outcome_status"], r["outcome"]), ("unknown", None))

    async def test_missing_outcomes_table_is_unknown(self):
        async with self.engine.begin() as c:
            await c.run_sync(outcomes_md.drop_all)
        await store.save_decision(self.sf, srow("d1"))
        await self.run_w(90)
        r = await self.row("d1")
        self.assertEqual((r["outcome_status"], r["outcome"]), ("unknown", None))
        async with self.engine.begin() as c:
            await c.run_sync(outcomes_md.create_all)

    async def test_window_env(self):
        import os
        from unittest import mock
        with mock.patch.dict(os.environ, {W.WINDOW_ENV: "120"}):
            self.assertEqual(W.window_seconds(), 120)
        with mock.patch.dict(os.environ, {W.WINDOW_ENV: "bad"}):
            self.assertEqual(W.window_seconds(), 86400)


class TestDryRun(Base):
    async def asyncSetUp(self):
        await Base.asyncSetUp(self)
        async with self.engine.begin() as c:
            await c.run_sync(outcomes_md.create_all)
        self.repo = OutcomeRepository(self.sf)

    run_w = TestOutcomeWorker.run_w
    seed_cover = TestOutcomeWorker.seed_cover
    row = TestOutcomeWorker.row


    async def snapshot(self):
        async with self.sf() as s:
            return [tuple(r) for r in (await s.execute(select(store.shadow_decisions).order_by(store.shadow_decisions.c.id))).all()]

    async def test_dry_run_reports_stats_and_writes_nothing(self):
        await self.repo.save(oc("cover", T0 - timedelta(hours=10), chat=999))
        await store.save_decision(self.sf, srow("d_obs", msg=1))
        await store.save_decision(self.sf, srow("d_exp", msg=2, created=T0 - timedelta(hours=5)))
        await store.save_decision(self.sf, srow("d_pend", msg=3, created=T0 + timedelta(minutes=50), chat=2))
        await self.repo.save(oc("e1", T0 + timedelta(minutes=5)))
        before = await self.snapshot()
        st = await W.run_once(self.sf, now=T0 + timedelta(minutes=70), window=WIN, dry_run=True)
        self.assertEqual((st["candidates"], st["observed"], st["expired"], st["pending"], st["would_change"]), (3, 1, 1, 1, 2))
        self.assertTrue(st["dry_run"])
        self.assertEqual({e["decision_id"] for e in st["examples"]}, {"d_obs", "d_exp"})
        self.assertNotIn("chat_id", str(st["examples"]))
        self.assertEqual(await self.snapshot(), before)           # DB untouched
        real = await W.run_once(self.sf, now=T0 + timedelta(minutes=70), window=WIN, dry_run=False)
        self.assertEqual((real["observed"], real["expired"]), (st["observed"], st["expired"]))  # same classification

    async def test_dry_run_env_flag(self):
        import os
        from unittest import mock
        with mock.patch.dict(os.environ, {W.DRY_RUN_ENV: "true"}):
            self.assertTrue(W.dry_run_enabled())
            await self.seed_cover(); await store.save_decision(self.sf, srow("d1"))
            st = await W.run_once(self.sf, now=T0 + timedelta(minutes=90), window=WIN)
            self.assertEqual((st["dry_run"], st["would_change"]), (True, 1))
            self.assertIsNone((await self.row("d1"))["outcome_status"])

    async def test_dry_run_unmigrated_table_no_ddl(self):
        from sqlalchemy import text
        from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
        from sqlalchemy.pool import StaticPool
        eng = create_async_engine("sqlite+aiosqlite://", poolclass=StaticPool); sf = async_sessionmaker(eng)
        async with eng.begin() as c:
            await c.run_sync(outcomes_md.create_all)
            await c.execute(text("CREATE TABLE shadow_decisions (id INTEGER PRIMARY KEY, decision_id VARCHAR(40), chat_id BIGINT, created_at TIMESTAMP)"))
            await c.execute(text("INSERT INTO shadow_decisions (decision_id, chat_id, created_at) VALUES ('old', 1, '2026-01-01 12:00:00')"))
        await OutcomeRepository(sf).save(oc("cover", T0 - timedelta(minutes=1), chat=9))
        st = await W.run_once(sf, now=T0 + timedelta(days=2), window=WIN, dry_run=True)
        self.assertEqual((st["candidates"], st["expired"]), (1, 1))
        self.assertIn("outcome_status", st["schema_missing"])
        async with sf() as s:
            cols = [r[1] for r in (await s.execute(text("PRAGMA table_info(shadow_decisions)"))).all()]
        self.assertEqual(cols, ["id", "decision_id", "chat_id", "created_at"])      # no ALTER happened
        await eng.dispose()

    async def test_history_before_capture_is_unknown_but_after_is_not(self):
        # capture started at T0; decision long before capture -> unknown (honest); decision after -> expired
        await self.repo.save(oc("first", T0, chat=999))
        await store.save_decision(self.sf, srow("before", msg=1, created=T0 - timedelta(days=3)))
        await store.save_decision(self.sf, srow("after", msg=2, created=T0 + timedelta(hours=1)))
        st = await W.run_once(self.sf, now=T0 + timedelta(days=3), window=WIN, dry_run=True)
        self.assertEqual((st["unknown"], st["expired"]), (1, 1))


class TestWorkerReward(TestOutcomeWorker):
    async def test_reward_v1_written_with_audit_trail(self):
        await self.seed_cover(); await store.save_decision(self.sf, srow("d1")); await store.save_decision(self.sf, srow("d2", chat=2, msg=2))
        await self.repo.save(oc("e1", T0 + timedelta(minutes=5)))                                    # CONTINUED
        await self.repo.save(Outcome("e2", None, 2, T0 + timedelta(minutes=6), OutcomeType.DEPOSIT, {"amount": 50.0}, None,
                                     OutcomeSource.POSTBACK, {}))
        await self.run_w(10)
        a, b = await self.row("d1"), await self.row("d2")
        self.assertEqual((a["outcome"], a["reward"], a["reward_version"]), ("CONTINUED", 0.0, "reward.v1"))
        self.assertEqual((b["outcome"], b["reward"], b["reward_version"]), ("DEPOSIT", 1.0, "reward.v1"))
        d = b["reward_detail"]
        self.assertEqual((d["status"], d["base_reward"], d["amount"], d["time_to_outcome_seconds"]), ("provisional", 1.0, 50.0, 360.0))
        self.assertIn("TOUCHES_UNAVAILABLE", d["flags"])              # sqlite test DB has no dialogs table: not guessed
        self.assertIn("CHARGEBACK_DATA_UNAVAILABLE", d["flags"])
        self.assertTrue(d["params_id"].startswith("rp_")); self.assertIn("decay", d["params"])
        await self.run_w(20)                                                                          # idempotent / set-once
        self.assertEqual((await self.row("d2"))["reward_detail"], d)

    async def test_silence_is_zero_and_unknown_gets_no_reward(self):
        await self.seed_cover(); await store.save_decision(self.sf, srow("quiet"))
        await store.save_decision(self.sf, srow("old", msg=2, created=T0 - timedelta(days=3), chat=5))   # before capture -> unknown
        await self.run_w(90)
        q, o = await self.row("quiet"), await self.row("old")
        self.assertEqual((q["outcome_status"], q["reward"], q["reward_version"]), ("expired", 0.0, "reward.v1"))
        self.assertEqual((q["reward_detail"]["outcome"], q["reward_detail"]["touch_penalty"]), ("SILENCE", 0.0))
        self.assertEqual((o["outcome_status"], o["reward"], o["reward_version"]), ("unknown", None, None))

    async def test_dry_run_records_no_reward(self):
        await self.seed_cover(); await store.save_decision(self.sf, srow("d1"))
        await self.repo.save(oc("e1", T0 + timedelta(minutes=5)))
        await W.run_once(self.sf, now=T0 + timedelta(minutes=10), window=WIN, dry_run=True)
        self.assertIsNone((await self.row("d1"))["reward_version"])
