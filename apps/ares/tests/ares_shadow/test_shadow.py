import ast
import asyncio
import copy
import os
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from sqlalchemy import select, func
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from ares_shadow import hook, store
from ares_shadow.decide import decide

ROOT = Path(__file__).resolve().parents[2]
PKG = ROOT / "ares_shadow"


def make_user(**kw):
    d = dict(stage="conversation", manual_mode=False, blocked=False)
    d.update(kw)
    return SimpleNamespace(**d)


def make_cs(intent="question"):
    return {"stage": "conversation", "conversation": {"intent": intent, "sentiment": 0.5,
            "complexity": 0.1, "messages_count": 3, "last_message": "SECRET TEXT"},
            "identity": {"username": "uname", "name": "Juan", "region": "MX"},
            "osint": {"priority": "LOW", "is_gamer": True}, "memory": {"a": 1},
            "risk": {"self_exclusion": False, "minor": False}}


class Base(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        from sqlalchemy.pool import StaticPool
        self.engine = create_async_engine("sqlite+aiosqlite://", poolclass=StaticPool)
        self.sf = async_sessionmaker(self.engine, expire_on_commit=False)
        store._ready.clear()
        hook._seen.clear()
        self.env = mock.patch.dict(os.environ, {"ARES_SHADOW_ENABLED": "true"})
        self.env.start()

    async def asyncTearDown(self):
        self.env.stop()
        await self.engine.dispose()

    async def drain(self):
        while hook._tasks:
            await asyncio.gather(*list(hook._tasks), return_exceptions=True)

    async def count(self):
        from sqlalchemy.exc import OperationalError
        try:
            async with self.sf() as s:
                return (await s.execute(select(func.count()).select_from(store.shadow_decisions))).scalar()
        except OperationalError:
            return 0  # table not created: nothing was written

    def sched(self, msg=1, **kw):
        args = dict(session_factory=self.sf, chat_id=111, message_id=msg, user=make_user(),
                    client_state=make_cs(), history=[{}, {}], regime="casual", reply_text="hola")
        args.update(kw)
        return hook.schedule_shadow(**args)


class TestShadow(Base):
    async def test_1_called_from_live_path(self):
        src = (ROOT / "main.py").read_text(encoding="utf-8")
        tree = ast.parse(src)
        fn = next(n for n in ast.walk(tree) if isinstance(n, ast.AsyncFunctionDef) and n.name == "on_message")
        calls = [(n.lineno, n.func.id) for n in ast.walk(fn)
                 if isinstance(n, ast.Call) and isinstance(n.func, ast.Name)]
        send = max(l for l, n in calls if n == "send_humanized")
        shadow = [l for l, n in calls if n == "_ares_shadow_schedule"]
        self.assertEqual(len(shadow), 1)
        self.assertGreater(shadow[0], send, "shadow must run after the reply is sent")
        gen = [l for l, n in calls if n == "generate_ai_reply"]
        self.assertTrue(gen and shadow[0] > gen[0])
        # the call sits inside try/except Exception
        tries = [t for t in ast.walk(fn) if isinstance(t, ast.Try)
                 and any(getattr(c, "lineno", 0) == shadow[0] for b in t.body for c in ast.walk(b))]
        self.assertTrue(any(h.type is not None and getattr(h.type, "id", "") == "Exception"
                            for t in tries for h in t.handlers))
        # on_message result is never assigned from the shadow call
        for n in ast.walk(fn):
            if isinstance(n, (ast.Assign, ast.AugAssign)) and isinstance(n.value, ast.Call) \
               and getattr(n.value.func, "id", "") == "_ares_shadow_schedule":
                self.fail("shadow result must not be used")

    async def test_2_persists_record(self):
        self.assertTrue(self.sched())
        await self.drain()
        async with self.sf() as s:
            row = (await s.execute(select(store.shadow_decisions))).mappings().one()
        self.assertEqual((row["chat_id"], row["message_id"]), (111, 1))
        self.assertEqual(row["decision_status"], "pre_uplift")
        self.assertTrue(row["shadow_mode"])
        self.assertEqual(row["production_action_proxy"], "CONTINUE_DIALOGUE")
        self.assertEqual(row["wait_baseline"]["uplift_status"], "not_estimated")
        self.assertIsNone(row["wait_baseline"]["uplift_vs_wait"])
        self.assertTrue(row["decision_id"].startswith("shd_"))
        self.assertGreaterEqual(len(row["candidate_actions"]), 5)
        self.assertNotIn("SECRET TEXT", str(row["state_snapshot"]))
        self.assertNotIn("uname", str(row["state_snapshot"]))
        self.assertNotIn("Juan", str(row["state_snapshot"]))

    def test_3_no_telegram_sender(self):
        banned = {"telethon", "send_humanized", "send_with_photo", "send_message", "reply", "client"}
        for p in PKG.glob("*.py"):
            tree = ast.parse(p.read_text())
            for n in ast.walk(tree):
                if isinstance(n, (ast.Import, ast.ImportFrom)):
                    mod = getattr(n, "module", None) or ",".join(a.name for a in n.names)
                    self.assertNotIn("telethon", mod)
                    self.assertNotEqual(mod.split(".")[0], "main")
                if isinstance(n, ast.Attribute):
                    self.assertNotIn(n.attr, {"send_message", "reply", "send_file", "edit_message", "delete_messages"})
                if isinstance(n, ast.Name):
                    self.assertNotIn(n.id, {"send_humanized", "send_with_photo", "event"})

    async def test_4_5_no_mutation_and_response_untouched(self):
        user, cs, hist = make_user(), make_cs(), [{"role": "user", "content": "x"}]
        before = (copy.deepcopy(vars(user)), copy.deepcopy(cs), copy.deepcopy(hist))
        reply = "hola que tal"
        self.sched(user=user, client_state=cs, history=hist, reply_text=reply)
        await self.drain()
        self.assertEqual(before, (vars(user), cs, hist))
        self.assertEqual(reply, "hola que tal")
        # hook returns only a bool: nothing flows back into production
        self.assertIsInstance(self.sched(msg=2), bool)

    async def test_6_exceptions_isolated(self):
        def boom():
            raise RuntimeError("db down")
        bad_sf = mock.MagicMock(side_effect=boom)
        self.assertTrue(self.sched(msg=5, session_factory=bad_sf))
        await self.drain()  # task swallowed the error
        # row-building failure (garbage args) -> False, no raise
        self.assertFalse(hook.schedule_shadow(session_factory=self.sf, chat_id="x", message_id=None,
                                              user=None, client_state=None, history=None, regime=None))
        # timeout is isolated too
        async def slow(*a, **k):
            await asyncio.sleep(5)
        with mock.patch.object(hook, "TIMEOUT_S", 0.05), mock.patch.object(store, "save_decision", slow):
            self.assertTrue(self.sched(msg=6))
            await self.drain()
        self.assertEqual(await self.count(), 0)

    async def test_7_idempotent(self):
        self.assertTrue(self.sched(msg=9))
        self.assertFalse(self.sched(msg=9))        # in-memory guard
        await self.drain()
        hook._seen.clear()                          # simulate restart
        self.assertTrue(self.sched(msg=9))
        await self.drain()                          # DB unique guard
        self.assertEqual(await self.count(), 1)

    async def test_8_production_works_with_shadow_failing_import(self):
        # main.py defines a no-op fallback if the package cannot be imported
        src = (ROOT / "main.py").read_text(encoding="utf-8")
        i = src.index("from ares_shadow import schedule_shadow as _ares_shadow_schedule")
        self.assertIn("def _ares_shadow_schedule(**_kw):", src[i:i + 400])
        self.assertIn("return False", src[i:i + 400])

    async def test_9_feature_flag(self):
        for val in ("false", "", "0", "no"):
            with mock.patch.dict(os.environ, {"ARES_SHADOW_ENABLED": val}):
                self.assertFalse(self.sched(msg=20))
        with mock.patch.dict(os.environ):
            os.environ.pop("ARES_SHADOW_ENABLED", None)
            self.assertFalse(self.sched(msg=21))   # default OFF
        await self.drain()
        self.assertEqual(await self.count(), 0)
        self.assertFalse(store._ready)             # table was never even created

    async def test_backlog_cap_no_storm(self):
        with mock.patch.object(hook, "MAX_PENDING", 0):
            self.assertFalse(self.sched(msg=30))


class TestDecide(unittest.TestCase):
    def snap(self, **kw):
        s = dict(stage="conversation", intent="question", risk={}, manual_mode=False, blocked=False)
        s.update(kw)
        return s

    def test_rules(self):
        self.assertEqual(decide(self.snap())["chosen_action"], "CONTINUE_DIALOGUE")
        self.assertEqual(decide(self.snap(intent="objection"))["chosen_action"], "HANDLE_OBJECTION")
        self.assertEqual(decide(self.snap(stage="offer"))["chosen_action"], "PRESENT_OFFER")
        self.assertEqual(decide(self.snap(intent="ready"))["chosen_action"], "PRESENT_OFFER")
        self.assertEqual(decide(self.snap(intent="ready", stage="new"))["chosen_action"], "CONTINUE_DIALOGUE")
        self.assertEqual(decide(self.snap(stage="deposited", intent="objection"))["chosen_action"], "CONTINUE_DIALOGUE")
        self.assertEqual(decide(self.snap(risk={"minor": True}))["chosen_action"], "HUMAN_HANDOFF")
        self.assertEqual(decide(self.snap(blocked=True))["chosen_action"], "WAIT")
        d = decide(self.snap())
        self.assertEqual(d["decision_status"], "pre_uplift")
        self.assertIn("WAIT", [c["action"] for c in d["candidate_actions"]])


if __name__ == "__main__":
    unittest.main()
