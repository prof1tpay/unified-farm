import ast
import asyncio
import json
import os
import re
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

from sqlalchemy import text
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

from ares_outcomes import capture, joiner, migrate
from ares_outcomes import repository as repo_mod
from ares_outcomes.contracts import Outcome
from ares_outcomes.repository import OutcomeRepository

ROOT = Path(__file__).resolve().parents[2]
T0 = datetime(2026, 10, 2, 12, 0, tzinfo=timezone.utc)
TS = int(T0.timestamp())


def out(oid="o1", did=None, at=T0, conf=None, typ="DEPOSIT", value=None):
    return Outcome(outcome_id=oid, decision_id=did, chat_id=5, observed_at=at, outcome_type=typ, value=value,
                   confidence=conf, source="POSTBACK", metadata={"k": [1]})


class Base(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.engine = create_async_engine("sqlite+aiosqlite://", poolclass=StaticPool)
        await migrate.ensure_schema(self.engine)
        self.sf = async_sessionmaker(self.engine, expire_on_commit=False)
        self.repo = OutcomeRepository(self.sf)
        capture._state.update(fails=0, paused_until=0.0)
        self.env = mock.patch.dict(os.environ, {})
        self.env.start()
        os.environ.pop(capture.FLAG, None)

    async def asyncTearDown(self):
        self.env.stop()
        await self.engine.dispose()

    async def drain(self):
        while capture._tasks:
            await asyncio.gather(*list(capture._tasks), return_exceptions=True)

    async def count(self):
        async with self.sf() as s:
            return (await s.execute(text("SELECT count(*) FROM outcomes"))).scalar()

    def on(self):
        return mock.patch.dict(os.environ, {capture.FLAG: "true"})


class CaptureTests(Base):
    async def test_flag_default_off_is_noop(self):
        self.assertFalse(capture.capture_enabled())
        self.assertFalse(capture.capture_outcome(out(), self.sf))
        self.assertFalse(capture.capture_event("postback", {"user_id": 5, "event": "deposit_success",
                                                           "event_id": "e", "timestamp": TS}, session_factory=self.sf))
        await self.drain()
        self.assertEqual(await self.count(), 0)
        for v in ("", "0", "false", "no", "off", "x"):
            with mock.patch.dict(os.environ, {capture.FLAG: v}):
                self.assertFalse(capture.capture_enabled(), v)
        self.assertNotEqual(capture.FLAG, "ARES_DECISION_EVIDENCE_ENABLED")

    async def test_flag_on_saves(self):
        with self.on():
            self.assertTrue(capture.capture_outcome(out(), self.sf))
            await self.drain()
        self.assertEqual(await self.repo.get("o1"), out())

    async def test_off_means_no_adapter_work(self):
        with mock.patch.object(capture, "adapt", side_effect=AssertionError("must not run")):
            self.assertFalse(capture.capture_event("postback", {}, session_factory=self.sf))

    async def test_observed_at_decision_id_confidence_untouched(self):
        past = datetime(2020, 1, 1, 3, 4, 5, 678901, tzinfo=timezone(timedelta(hours=-5)))
        cases = [out("a", did=None, at=past, conf=0.25), out("b", did="pd_real", at=T0, conf=None)]
        with self.on():
            for o in cases:
                capture.capture_outcome(o, self.sf)
            await self.drain()
        for o in cases:
            got = await self.repo.get(o.outcome_id)
            self.assertEqual((got.observed_at, got.decision_id, got.confidence), (o.observed_at, o.decision_id, o.confidence))
        self.assertIsNone((await self.repo.get("a")).decision_id)         # nothing computed
        self.assertEqual((await self.repo.get("b")).decision_id, "pd_real")

    async def test_no_mutation_of_outcome(self):
        o = out(did="pd_1", conf=0.5, value={"amount": 1})
        before = o.to_dict()
        with self.on(), mock.patch.object(OutcomeRepository, "save", autospec=True) as save:
            save.return_value = True
            capture.capture_outcome(o, self.sf)
            await self.drain()
        self.assertIs(save.call_args.args[1], o)                         # the very same object, unmodified
        self.assertEqual(o.to_dict(), before)

    async def test_repository_exception_is_production_safe(self):
        class Boom(OutcomeRepository):
            async def save(self, outcome):
                raise RuntimeError("db down")
        with self.on(), mock.patch("ares_outcomes.repository.OutcomeRepository", Boom), \
                self.assertLogs("ares_outcomes", level="ERROR") as lg:
            self.assertTrue(capture.capture_outcome(out(), self.sf))     # production got a normal return value
            await self.drain()
        self.assertEqual(capture._state["fails"], 1)
        self.assertIn("RuntimeError", lg.output[0])
        self.assertNotIn("db down", lg.output[0])                        # minimal text only
        self.assertEqual(await self.count(), 0)

    async def test_missing_table_and_breaker(self):
        async with self.sf() as s:
            await s.execute(text("DROP TABLE outcomes"))
            await s.commit()
        with self.on(), self.assertLogs("ares_outcomes", level="ERROR"):
            for i in range(3):
                capture.capture_outcome(out(f"x{i}"), self.sf)
                await self.drain()
            self.assertGreater(capture._state["paused_until"], 0)
            self.assertFalse(capture.capture_outcome(out("x9"), self.sf))   # paused

    async def test_duplicate_outcome(self):
        with self.on(), self.assertLogs("ares_outcomes", level="INFO") as lg:
            capture.capture_outcome(out(), self.sf)
            await self.drain()
            capture.capture_outcome(out(), self.sf)
            await self.drain()
        self.assertEqual(await self.count(), 1)
        self.assertTrue(any("saved" in m for m in lg.output) and any("duplicate-skipped" in m for m in lg.output))

    async def test_conflicting_outcome_logged_not_raised(self):
        with self.on():
            capture.capture_outcome(out(conf=0.5), self.sf)
            await self.drain()
            with self.assertLogs("ares_outcomes", level="ERROR") as lg:
                self.assertTrue(capture.capture_outcome(out(conf=0.9), self.sf))
                await self.drain()
        self.assertIn("conflict", lg.output[0])
        self.assertEqual((await self.repo.get("o1")).confidence, 0.5)    # existing kept, no overwrite
        self.assertEqual(capture._state["fails"], 0)                      # a conflict is not a DB failure

    async def test_rejects_non_outcome_and_no_loop(self):
        with self.on(), self.assertLogs("ares_outcomes", level="ERROR"):
            for bad in (None, out().to_dict(), "x"):
                self.assertFalse(capture.capture_outcome(bad, self.sf))
        self.assertEqual(capture._tasks, set())
        with self.on(), mock.patch.object(capture.asyncio, "get_running_loop", side_effect=RuntimeError):
            self.assertFalse(capture.capture_outcome(out(), self.sf))

    async def test_never_calls_joiner(self):
        with self.on(), mock.patch.object(joiner, "join", side_effect=AssertionError), \
                mock.patch.object(joiner, "join_all", side_effect=AssertionError):
            capture.capture_outcome(out(), self.sf)
            capture.capture_event("postback", {"user_id": 5, "event": "deposit_success", "event_id": "e1",
                                               "timestamp": TS}, session_factory=self.sf)
            await self.drain()
        self.assertEqual(await self.count(), 2)

    async def test_capture_event_postback_as_main_passes_it(self):
        # exactly the dict the main.py postback hook builds (no payload)
        with self.on():
            self.assertTrue(capture.capture_event(
                "postback", {"user_id": 777, "event": "deposit_success", "event_id": "evt-1", "amount": 25.5,
                             "timestamp": TS}, session_factory=self.sf))
            await self.drain()
        o = await self.repo.get("postback:777:deposit_success:evt-1")
        self.assertEqual((o.outcome_type.value, o.chat_id, o.observed_at, o.value, o.decision_id),
                         ("DEPOSIT", 777, T0, {"amount": 25.5}, None))

    async def test_capture_event_telegram_as_main_passes_it(self):
        with self.on():
            capture.capture_event("telegram", {"message_id": 42, "user_id": 777, "role": "user", "date": T0},
                                  session_factory=self.sf)
            await self.drain()
        o = await self.repo.get("telegram:777:42")
        self.assertEqual((o.outcome_type.value, o.observed_at, o.decision_id), ("CONTINUED", T0, None))

    async def test_capture_event_skips_unsupported_and_garbage(self):
        with self.on():
            for src, data in (("postback", {"user_id": 5, "event": "reject", "event_id": "e", "timestamp": TS}),
                              ("postback", {"user_id": 5, "event": "deposit_success", "event_id": "e"}),   # no timestamp
                              ("telegram", {"message_id": 1, "user_id": 5, "role": "user", "date": None}),
                              ("llm", {}), (None, None), ("postback", None)):
                self.assertFalse(capture.capture_event(src, data, session_factory=self.sf), (src, data))
            await self.drain()
        self.assertEqual(await self.count(), 0)

    async def test_capture_event_never_raises(self):
        with self.on(), mock.patch.object(capture, "adapt", side_effect=RuntimeError("x")):
            self.assertFalse(capture.capture_event("postback", {}, session_factory=self.sf))


class MainIntegrationSmoke(unittest.TestCase):
    """main.py carries exactly one import + two no-op-by-default hook calls, placed at existing event points."""
    SRC = (ROOT / "main.py").read_text(encoding="utf-8")

    def test_minimal_references(self):
        self.assertEqual(self.SRC.count("ares_outcomes"), 1)
        self.assertEqual(self.SRC.count("_ares_outcome_capture("), 2 + 1)      # fallback def + 2 calls
        self.assertIn("ARES_OUTCOME_CAPTURE_ENABLED", self.SRC)                # documented in the import comment only
        self.assertNotIn("os.getenv(\"ARES_OUTCOME_CAPTURE_ENABLED", self.SRC)

    def test_hook_placement(self):
        i_commit = self.SRC.index("await db.commit()\n\n                # ARES Outcome capture: the committed postback")
        i_bcast = self.SRC.index('await broadcast_event(\n                        "postback"', i_commit)
        self.assertLess(i_commit, i_bcast)                                      # after commit, before broadcast
        j_claim = self.SRC.index("Duplicate message ignored user=%s message=%s")
        j_hook = self.SRC.index('_ares_outcome_capture(\n            "telegram"')
        j_text = self.SRC.index('text = event.message.message or ""', j_hook)
        self.assertLess(j_claim, j_hook)                                        # after dedup (claim_message)
        self.assertLess(j_hook, j_text)

    def test_hooks_pass_no_pii_or_free_text(self):
        for call in re.findall(r'_ares_outcome_capture\(\s*"(\w+)",\s*\{(.*?)\},\s*session_factory', self.SRC, re.S):
            src, body = call
            self.assertIn(src, ("postback", "telegram"))
            for banned in ("payload", "text", "content", "phone", "email", "card", "token", "username", "first_name"):
                self.assertNotIn(banned, body.replace("event_id", ""), (src, banned))

    def test_main_compiles_and_has_no_other_changes_to_ledger_hooks(self):
        ast.parse(self.SRC)
        self.assertEqual(self.SRC.count("_ares_ledger_record("), 2)             # def fallback + the one call (unchanged)


class SafetyTests(unittest.TestCase):
    SRC = ROOT / "ares_outcomes" / "capture.py"
    BANNED = ("main", "telethon", "fastapi", "starlette", "aiohttp", "httpx", "requests", "socket", "urllib",
              "pickle", "subprocess", "openai", "anthropic", "ares_decisions", "ares_shadow", "ares_osint",
              "ares_evidence", "scout", "client_state", "sqlalchemy")

    def test_imports_calls_and_vocabulary(self):
        tree = ast.parse(self.SRC.read_text(encoding="utf-8"))
        for n in ast.walk(tree):
            mods = ([a.name for a in n.names] if isinstance(n, ast.Import)
                    else [n.module or ""] if isinstance(n, ast.ImportFrom) else [])
            for m in mods:
                self.assertNotIn(m.split(".")[0], self.BANNED, m)
                self.assertNotIn(m, {"ares_outcomes.joiner", "ares_outcomes.migrate", "ares_outcomes.store"}, m)
            if isinstance(n, ast.Call):
                fn = n.func
                name = fn.id if isinstance(fn, ast.Name) else fn.attr if isinstance(fn, ast.Attribute) else ""
                self.assertNotIn(name, {"join", "join_all", "now", "utcnow", "today", "time_ns", "eval", "exec",
                                        "open", "update", "delete", "create_all", "text"}, name)
        src = self.SRC.read_text(encoding="utf-8").lower()
        for w in ("attribut", "nearest", "decision_id =", "replace(", "datetime", "create table"):
            self.assertNotIn(w, src.replace("no attribution", "").replace("no join, no attribution", ""), w)

    def test_import_pulls_no_db_or_runtime(self):
        import subprocess
        import sys
        code = ("import sys, ares_outcomes.capture;"
                "bad=[m for m in ('main','telethon','sqlalchemy','fastapi','requests','httpx',"
                "'ares_decisions','ares_shadow','ares_osint','ares_outcomes.repository') "
                "if m in sys.modules]; print(','.join(bad)); sys.exit(1 if bad else 0)")
        r = subprocess.run([sys.executable, "-c", code], cwd=str(ROOT), capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)

    def test_only_main_hooks_capture(self):
        hits = []
        for d in ("ares_decisions", "ares_shadow", "ares_osint", "ares_evidence"):
            for f in (ROOT / d).rglob("*.py"):
                if "ares_outcomes" in f.read_text(encoding="utf-8"):
                    hits.append(str(f.relative_to(ROOT)))
        self.assertEqual(hits, [])


if __name__ == "__main__":
    unittest.main()
