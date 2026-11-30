"""Shadow Uplift is analytics only: it cannot select an action, change a decision, a reply or its timing, block Telegram, call an LLM / the
network, use randomness, and every failure of it is fail-open for production."""
import ast
import asyncio
import os
import re
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

from ares_decisions import migrate as dec_migrate, recorder, store
from ares_uplift import capture, migrate
from ares_uplift.repository import ShadowRepository

ROOT = Path(__file__).resolve().parents[2]
REC_SRC = (ROOT / "ares_decisions" / "recorder.py").read_text(encoding="utf-8")
MAIN_SRC = (ROOT / "main.py").read_text(encoding="utf-8")
BANNED = {"random", "secrets", "uuid", "requests", "httpx", "aiohttp", "socket", "urllib", "http", "openai", "anthropic", "telethon", "fastapi",
          "subprocess", "main", "language_layer", "scout"}


def closure(start: str) -> dict[str, Path]:
    """Every in-repo module reachable from `start` through imports (static)."""
    seen, todo = {}, [start]
    while todo:
        mod = todo.pop()
        if mod in seen:
            continue
        p = ROOT / (mod.replace(".", "/") + ".py")
        if not p.exists():
            p = ROOT / mod.replace(".", "/") / "__init__.py"
        if not p.exists():
            continue
        seen[mod] = p
        for n in ast.walk(ast.parse(p.read_text(encoding="utf-8"))):
            names = [a.name for a in n.names] if isinstance(n, ast.Import) else ([n.module or ""] + [f"{n.module}.{a.name}" for a in n.names]) if isinstance(n, ast.ImportFrom) else []
            todo += [m for m in names if m.startswith("ares_")]
    return seen


class ArchitectureTests(unittest.TestCase):
    def test_import_closure_has_no_llm_network_randomness_or_production_runtime(self):
        mods = closure("ares_uplift.capture")
        self.assertIn("ares_uplift.policy", mods)
        for name, p in mods.items():
            for n in ast.walk(ast.parse(p.read_text(encoding="utf-8"))):
                found = [a.name for a in n.names] if isinstance(n, ast.Import) else [n.module or ""] if isinstance(n, ast.ImportFrom) else []
                for m in found:
                    self.assertNotIn(m.split(".")[0], BANNED, f"{name}: {m}")
        # nothing in the closure is a production decision / reply / activation component
        for forbidden in ("ares_uplift.adapter", "ares_uplift.activation", "ares_uplift.api", "ares_shadow", "ares_osint", "ares_decisions"):
            self.assertFalse([m for m in mods if m == forbidden or m.startswith(forbidden + ".")], forbidden)

    def test_capture_never_selects_an_action_or_reads_activation_state(self):
        src = (ROOT / "ares_uplift" / "capture.py").read_text(encoding="utf-8")
        for w in ("select_action", "ActivationRepository", "kill_switch", "influence_allowed", "send_humanized", "generate_ai_reply", "event.reply",
                  "select_ai_route", "client.send"):
            self.assertNotIn(w, src, w)
        self.assertNotIn("production_decisions", src)                                  # it never scans history: only the decision it is handed
        self.assertFalse(isinstance(ast.parse(src).body[0], ast.AsyncFunctionDef))
        fn = next(n for n in ast.walk(ast.parse(src)) if isinstance(n, ast.FunctionDef) and n.name == "schedule_shadow")
        self.assertFalse([n for n in ast.walk(fn) if isinstance(n, ast.Await)])       # synchronous: it only schedules a background task

    def test_recommended_action_stays_an_analytic_field(self):
        for name, text_ in (("main.py", MAIN_SRC), ("recorder.py", REC_SRC)):
            self.assertNotIn("recommended_action", text_, name)
            self.assertNotIn("ShadowRecord", text_, name)
        for f in ROOT.glob("*.py"):
            if f.name != "main.py":
                self.assertNotIn("recommended_action", f.read_text(encoding="utf-8"), f.name)
        users = []
        for d in ROOT.iterdir():
            if d.is_dir() and d.name.startswith("ares_") and d.name != "ares_uplift":
                for f in d.rglob("*.py"):
                    if "recommended_action" in f.read_text(encoding="utf-8"):
                        users.append(str(f.relative_to(ROOT)))
        self.assertEqual(users, [])                                                     # no other production package even knows the field

    def test_recorder_hook_discards_the_result_and_sits_after_the_ledger_work(self):
        self.assertEqual(REC_SRC.count("_uplift_shadow(decision, session_factory)"), 1)
        fn = next(n for n in ast.walk(ast.parse(REC_SRC)) if isinstance(n, ast.FunctionDef) and n.name == "record_production_decision")
        calls = [n for n in ast.walk(fn) if isinstance(n, ast.Expr) and isinstance(n.value, ast.Call)
                 and getattr(n.value.func, "id", "") == "_uplift_shadow"]
        self.assertEqual(len(calls), 1)                                                 # a bare expression statement: the result is never used
        assigned = [n for n in ast.walk(fn) if isinstance(n, ast.Assign) and "_uplift_shadow" in ast.dump(n)]
        self.assertEqual(assigned, [])
        self.assertLess(REC_SRC.index("asyncio.get_running_loop().create_task(_persist("), REC_SRC.index("_uplift_shadow(decision, session_factory)"))
        self.assertLess(REC_SRC.index("_uplift_shadow(decision, session_factory)"), REC_SRC.index("return decision.decision_id", REC_SRC.index("_uplift_shadow(decision")))

    def test_main_never_references_shadow_uplift_output(self):
        self.assertEqual(MAIN_SRC.count("ares_uplift"), 1)                               # the admin router only
        for w in ("ares_uplift.capture", "uplift_shadow", "ShadowRepository", "select_action", "UpliftService("):
            self.assertNotIn(w, MAIN_SRC, w)


class FailOpenAndTimingTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.engine = create_async_engine("sqlite+aiosqlite://", poolclass=StaticPool)
        await dec_migrate.ensure_schema(self.engine)
        await migrate.ensure_schema(self.engine)
        self.sf = async_sessionmaker(self.engine, expire_on_commit=False)
        recorder._seen.clear()
        recorder._state.update(fails=0, paused_until=0.0)
        capture._state.update(fails=0, paused_until=0.0)
        self.env = mock.patch.dict(os.environ, {"ARES_DECISION_LEDGER_ENABLED": "true", "ARES_UPLIFT_SHADOW_ENABLED": "true"})
        self.env.start()
        for k in ("ARES_UPLIFT_ENABLED", "ARES_DECISION_EVIDENCE_ENABLED", "ARES_RESPONSE_BOUNDARY_ENABLED"):
            os.environ.pop(k, None)

    async def asyncTearDown(self):
        for t in list(capture._tasks):
            t.cancel()
        self.env.stop()
        await self.engine.dispose()

    async def drain(self):
        while recorder._tasks or capture._tasks:
            await asyncio.gather(*list(recorder._tasks), *list(capture._tasks), return_exceptions=True)

    def record(self, msg=1):
        return recorder.record_production_decision(session_factory=self.sf, chat_id=5, message_id=msg, regime="casual", trigger="safety",
                                                   client_state={"stage": "new", "conversation": {"intent": "question", "sentiment": 0.7, "messages_count": 2}})

    async def test_decision_and_reply_data_are_identical_with_shadow_on_or_off(self):
        did_on = self.record(1)
        await self.drain()
        with mock.patch.dict(os.environ, {"ARES_UPLIFT_SHADOW_ENABLED": "false"}):
            did_off = self.record(2)
            await self.drain()
        async with self.sf() as s:
            rows = {r["message_id"]: dict(r) for r in (await s.execute(select(store.production_decisions))).mappings().all()}
        strip = lambda r: {k: v for k, v in r.items() if k not in ("id", "decision_id", "message_id", "created_at")}
        self.assertEqual(strip(rows[1]), strip(rows[2]))                                 # the ledger decision does not depend on the shadow flag
        self.assertTrue(did_on.startswith("pd_") and did_off.startswith("pd_"))
        async with self.sf() as s:
            self.assertEqual((await s.execute(text("select count(*) from uplift_shadow"))).scalar(), 1)   # only the flagged one was analysed

    async def test_shadow_failure_is_fail_open_for_the_ledger_call(self):
        with mock.patch.object(recorder, "_uplift_shadow", side_effect=RuntimeError("boom")):
            did = self.record(1)                                                         # the hook raising must not escape...
        # ...record_production_decision swallows it, but the contract is stronger: the *real* hook never raises either
        with mock.patch.object(capture.asyncio, "get_running_loop", side_effect=RuntimeError("no loop")):
            did2 = self.record(2)
        self.assertTrue(did2 is None or did2.startswith("pd_"))
        for bad in (None, SimpleNamespace(), object(), 5):
            self.assertIsInstance(capture.schedule_shadow(bad, self.sf), bool)           # never raises
        await self.drain()

    async def test_shadow_persistence_failure_never_touches_the_response_path(self):
        class Boom:
            def __call__(self):
                raise RuntimeError("db down")
        with mock.patch.object(ShadowRepository, "save", side_effect=RuntimeError("db down")), self.assertLogs("ares_uplift", level="ERROR"):
            did = self.record(1)
            await self.drain()
        self.assertTrue(did.startswith("pd_"))
        async with self.sf() as s:
            self.assertEqual((await s.execute(text("select count(*) from production_decisions"))).scalar(), 1)   # the real decision is intact
        self.assertEqual(capture._state["fails"], 1)

    async def test_shadow_does_not_delay_the_caller(self):
        async def slow_save(self_, rec):
            await asyncio.sleep(3)
            return True
        with mock.patch.object(ShadowRepository, "save", slow_save):
            t0 = time.perf_counter()
            self.assertTrue(capture.schedule_shadow(SimpleNamespace(decision_id="pd_x", chat_id=5, created_at=__import__("datetime").datetime.now(__import__("datetime").timezone.utc),
                                                                    regime="casual", trigger=None, client_state_snapshot=None), self.sf))
            elapsed = time.perf_counter() - t0
            self.assertLess(elapsed, 0.05)                                                # scheduling only; the 3 s write happens in the background
            t0 = time.perf_counter()
            self.record(9)
            self.assertLess(time.perf_counter() - t0, 0.05)                              # the ledger call returns immediately too
            for t in list(capture._tasks):
                t.cancel()

    async def test_backlog_and_breaker_drop_shadow_work_not_production_work(self):
        capture._state["paused_until"] = time.monotonic() + 60
        self.assertFalse(capture.schedule_shadow(SimpleNamespace(decision_id="pd_x", chat_id=5), self.sf))
        did = self.record(3)
        await self.drain()
        self.assertTrue(did.startswith("pd_"))

    async def test_shadow_record_is_analytic_only_and_deterministic(self):
        self.record(1)
        await self.drain()
        rec = await ShadowRepository(self.sf).get_by_decision_id((await self._only_decision_id()))
        self.assertIsNone(rec.recommended_action)                                         # current data: nothing is recommended
        self.assertEqual((rec.reason, rec.data_quality.value), ("no_evaluation", "INSUFFICIENT_DATA"))
        again = capture.build_shadow_record(SimpleNamespace(decision_id=rec.decision_id, chat_id=5, created_at=rec.computed_at, regime="casual",
                                                           trigger="safety", client_state_snapshot={"stage": "new"}), None, now=rec.computed_at)
        again2 = capture.build_shadow_record(SimpleNamespace(decision_id=rec.decision_id, chat_id=5, created_at=rec.computed_at, regime="casual",
                                                            trigger="safety", client_state_snapshot={"stage": "new"}), None, now=rec.computed_at)
        self.assertEqual(again, again2)                                                   # no hidden randomness

    async def _only_decision_id(self):
        async with self.sf() as s:
            return (await s.execute(text("select decision_id from production_decisions"))).scalar()


class StatusWithShadowOnTests(unittest.IsolatedAsyncioTestCase):
    async def test_status_shows_shadow_on_and_production_influence_closed(self):
        from ares_uplift.service import UpliftService
        engine = create_async_engine("sqlite+aiosqlite://", poolclass=StaticPool)
        from ares_outcomes import migrate as om
        from ares_response_boundary import migrate as rm
        for m in (dec_migrate, om, rm, migrate):
            await m.ensure_schema(engine)
        async with engine.begin() as c:
            await c.execute(text("CREATE TABLE ai_activity (id integer primary key, user_id bigint, event_type text, created_at timestamp)"))
        svc = UpliftService(async_sessionmaker(engine, expire_on_commit=False), env={"ARES_UPLIFT_SHADOW_ENABLED": "true"})
        st = await svc.status()
        self.assertEqual((st["shadow"]["flag"], st["shadow"]["table_ready"], st["kill_switch"], st["influence_possible"]), (True, True, False, False))
        self.assertEqual((st["status"], st["locked"], st["enable_button_enabled"], st["control_status"], st["activation_storage"]), ("OFF", True, False, "CONTROL_UNAVAILABLE", "ready"))
        self.assertIn("unique_leads", st["missing_gates"])                                # 500 is not a condition for Shadow, only for activation
        await engine.dispose()


if __name__ == "__main__":
    unittest.main()
