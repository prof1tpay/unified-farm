import ast
import asyncio
import logging
import os
import re
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from sqlalchemy import text
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

from ares_response_boundary import capture, migrate
from ares_response_boundary.repository import ResponseBoundaryRepository

ROOT = Path(__file__).resolve().parents[2]
MAIN_SRC = (ROOT / "main.py").read_text(encoding="utf-8")
T_SEND = datetime(2026, 10, 2, 12, 5, 30, 123456, tzinfo=timezone.utc)      # the instant the (fake) Telegram call returns
T_DECISION = datetime(2026, 10, 2, 12, 0, tzinfo=timezone.utc)


def load_send_humanized(parts, session_factory):
    """Compile the REAL send_humanized from main.py (AST slice) with stubs for the Telegram/event side."""
    tree = ast.parse(MAIN_SRC)
    fn = next(n for n in tree.body if isinstance(n, ast.AsyncFunctionDef) and n.name == "send_humanized")
    ns = {"re": re, "asyncio": asyncio, "logger": logging.getLogger("test_main"), "SessionLocal": session_factory,
          "_maybe_lowercase": lambda t, prob=0.1: t, "_split_reply_into_parts": lambda t: list(parts),
          "_MULTI_MSG_GAP_SEC": 0, "type_with_delay": _noop,
          "_ares_boundary_sent": capture.capture_sent, "_ares_boundary_failed": capture.capture_failed}
    exec(compile(ast.Module(body=[fn], type_ignores=[]), "main_send_humanized", "exec"), ns)
    return ns["send_humanized"]


async def _noop(*a, **k):
    return None


class FakeEvent:
    """Fake Telethon event. reply() 'sends' (moves the shared clock to T_SEND) or raises for the given part indexes."""
    def __init__(self, clock_state, fail=(), ids=None, with_date=True, no_id=False):
        self.calls, self.fail, self.state, self.with_date, self.no_id = [], set(fail), clock_state, with_date, no_id
        self.ids = ids or {}

    async def answer_chat_action(self, *_):
        return None

    async def reply(self, part):
        i = len(self.calls)
        self.calls.append(part)
        if i in self.fail:
            self.state["t"] = T_SEND + timedelta(seconds=i)
            raise RuntimeError("telegram down")
        self.state["t"] = T_SEND + timedelta(seconds=7 * i)             # the clock moves ONLY when a send happens
        msg = SimpleNamespace(date=(T_SEND.replace(microsecond=0) if self.with_date else None))
        if not self.no_id:
            msg.id = self.ids.get(i, 5000 + i)
        return msg


class Base(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.engine = create_async_engine("sqlite+aiosqlite://", poolclass=StaticPool)
        await migrate.ensure_schema(self.engine)
        self.sf = async_sessionmaker(self.engine, expire_on_commit=False)
        self.repo = ResponseBoundaryRepository(self.sf)
        capture._state.update(fails=0, paused_until=0.0)
        self.state = {"t": T_DECISION}                                   # clock frozen at decision time until a send happens
        self.clock_reads = 0

        def clock():
            self.clock_reads += 1
            return self.state["t"]
        self.p_clock = mock.patch.object(capture, "_utcnow", clock)
        self.p_clock.start()
        self.p_env = mock.patch.dict(os.environ, {})
        self.p_env.start()
        os.environ.pop(capture.FLAG, None)

    async def asyncTearDown(self):
        self.p_clock.stop()
        self.p_env.stop()
        await self.engine.dispose()

    def on(self):
        return mock.patch.dict(os.environ, {capture.FLAG: "true"})

    async def drain(self):
        while capture._tasks:
            await asyncio.gather(*list(capture._tasks), return_exceptions=True)

    async def rows(self):
        async with self.sf() as s:
            return (await s.execute(text("SELECT response_boundary_id FROM response_boundaries ORDER BY sent_at"))).scalars().all()

    async def send(self, parts, decision_id="pd_abc", **ev):
        event = FakeEvent(self.state, **ev)
        fn = load_send_humanized(parts, self.sf)
        await fn(event, " ".join(parts), 777, decision_id=decision_id)
        await self.drain()
        return event


class CaptureThroughRealSendPathTests(Base):
    async def test_flag_default_off_changes_nothing(self):
        self.assertFalse(capture.capture_enabled())
        ev = await self.send(["hola", "como estas"])
        self.assertEqual(ev.calls, ["hola", "como estas"])               # messages still sent exactly as before
        self.assertEqual(await self.rows(), [])
        self.assertEqual(self.clock_reads, 0)                            # no clock read at all while off
        for v in ("", "0", "false", "off", "x"):
            with mock.patch.dict(os.environ, {capture.FLAG: v}):
                self.assertFalse(capture.capture_enabled(), v)
        self.assertNotEqual(capture.FLAG, "ARES_DECISION_LEDGER_ENABLED")

    async def test_successful_send_records_exactly_one_sent_per_part(self):
        with self.on():
            ev = await self.send(["uno", "dos", "tres"], ids={0: 111, 1: 222, 2: 333})
        self.assertEqual(len(ev.calls), 3)
        got = await self.repo.get_by_decision_id("pd_abc")
        self.assertEqual(len(got), 3)
        self.assertEqual([b.telegram_message_id for b in got], [111, 222, 333])           # Telegram ids preserved
        self.assertTrue(all(b.status.value == "SENT" and b.is_boundary and b.chat_id == 777 for b in got))
        self.assertEqual([dict(b.metadata)["part_index"] for b in got], [0, 1, 2])
        self.assertEqual({dict(b.metadata)["parts_total"] for b in got}, {3})
        self.assertEqual(len(await self.rows()), 3)

    async def test_sent_at_is_the_send_event_not_decision_time_or_start(self):
        with self.on():
            await self.send(["uno", "dos"])
        got = await self.repo.get_by_decision_id("pd_abc")
        self.assertEqual([b.sent_at for b in got], [T_SEND, T_SEND + timedelta(seconds=7)])   # microseconds kept
        for b in got:
            self.assertGreater(b.sent_at, T_DECISION)                    # never the decision / processing-start time
            self.assertEqual(dict(b.metadata)["timestamp_source"], "send_path_clock")
            self.assertEqual(dict(b.metadata)["telegram_date"], T_SEND.replace(microsecond=0).isoformat())
        self.assertNotEqual(got[0].sent_at, T_SEND.replace(microsecond=0))        # Telegram's whole-second date is not sent_at
        self.assertEqual(self.clock_reads, 2)                            # exactly one clock read per sent part, after the send

    async def test_no_boundary_exists_before_the_send(self):
        seen = {}

        class Probe(FakeEvent):
            async def reply(inner, part):
                seen["rows_before_send"] = len(await self.rows())
                seen["clock_reads_before_send"] = self.clock_reads
                return await super().reply(part)
        with self.on():
            fn = load_send_humanized(["uno"], self.sf)
            await fn(Probe(self.state), "uno", 777, decision_id="pd_abc")
            await self.drain()
        self.assertEqual((seen["rows_before_send"], seen["clock_reads_before_send"]), (0, 0))
        self.assertEqual(len(await self.rows()), 1)

    async def test_decision_id_preserved_and_missing_means_unlinked(self):
        with self.on():
            await self.send(["a"], decision_id="pd_abc")
            self.state["t"] = T_DECISION
            await self.send(["b"], decision_id=None, ids={0: 9001})
        linked = await self.repo.get_by_decision_id("pd_abc")
        self.assertEqual((len(linked), linked[0].decision_id, dict(linked[0].metadata)["linkage"]), (1, "pd_abc", "decision"))
        async with self.sf() as s:
            ids = (await s.execute(text("SELECT response_boundary_id FROM response_boundaries WHERE decision_id IS NULL"))).scalars().all()
        self.assertEqual(len(ids), 1)
        un = await self.repo.get_by_id(ids[0])
        self.assertEqual((un.decision_id, dict(un.metadata)["linkage"], un.telegram_message_id), (None, "unlinked", 9001))

    async def test_failed_send_is_not_a_boundary_and_production_continues(self):
        with self.on():
            ev = await self.send(["uno", "dos", "tres"], fail={1}, ids={0: 111, 2: 333})
        self.assertEqual(len(ev.calls), 3)                               # production kept going after the failure
        got = await self.repo.get_by_decision_id("pd_abc")
        by_part = {dict(b.metadata)["part_index"]: b for b in got}
        self.assertEqual({k: v.status.value for k, v in by_part.items()}, {0: "SENT", 1: "FAILED", 2: "SENT"})
        self.assertIsNone(by_part[1].telegram_message_id)
        self.assertFalse(by_part[1].is_boundary)
        self.assertEqual([b.telegram_message_id for b in got if b.is_boundary], [111, 333])   # only real sends are boundaries

    async def test_all_parts_failed_yields_no_valid_sent_boundary(self):
        with self.on():
            await self.send(["uno", "dos"], fail={0, 1})
        got = await self.repo.get_by_decision_id("pd_abc")
        self.assertEqual([b.status.value for b in got], ["FAILED", "FAILED"])
        self.assertFalse(any(b.is_boundary for b in got))

    async def test_message_without_id_records_nothing(self):
        with self.on():
            ev = await self.send(["uno"], no_id=True)
        self.assertEqual(ev.calls, ["uno"])
        self.assertEqual(await self.rows(), [])                          # no id -> no invented boundary

    async def test_capture_failure_never_blocks_production(self):
        class Boom(ResponseBoundaryRepository):
            async def save(self, b):
                raise RuntimeError("db down")
        with self.on(), mock.patch("ares_response_boundary.repository.ResponseBoundaryRepository", Boom), \
                self.assertLogs("ares_response_boundary", level="ERROR") as lg:
            ev = await self.send(["uno", "dos"])
        self.assertEqual(ev.calls, ["uno", "dos"])                       # every message still sent
        self.assertEqual(capture._state["fails"], 2)
        self.assertTrue(all("RuntimeError" in m and "db down" not in m for m in lg.output))
        with self.on(), mock.patch.object(capture, "build_sent", side_effect=ValueError("x")), \
                self.assertLogs("ares_response_boundary", level="ERROR"):
            self.assertEqual((await self.send(["tres"])).calls, ["tres"])
        with self.on(), mock.patch.object(capture.asyncio, "get_running_loop", side_effect=RuntimeError):
            self.assertFalse(capture.capture_sent(sent_message=SimpleNamespace(id=1), chat_id=1, session_factory=self.sf))

    async def test_missing_table_and_breaker(self):
        async with self.sf() as s:
            await s.execute(text("DROP TABLE response_boundaries"))
            await s.commit()
        with self.on(), self.assertLogs("ares_response_boundary", level="ERROR"):
            ev = await self.send(["a", "b", "c"])
            self.assertEqual(len(ev.calls), 3)
            self.assertGreater(capture._state["paused_until"], 0)        # 3 failures open the breaker
            self.assertFalse(capture.capture_sent(sent_message=SimpleNamespace(id=5), chat_id=1, session_factory=self.sf))

    async def test_ids_are_deterministic_not_random(self):
        with self.on():
            await self.send(["a"], ids={0: 4242})
        first = await self.rows()
        self.state["t"] = T_DECISION
        async with self.sf() as s:
            await s.execute(text("DELETE FROM response_boundaries"))
            await s.commit()
        with self.on():
            await self.send(["a"], ids={0: 4242})
        self.assertEqual(await self.rows(), first)                       # same send -> same id
        self.assertTrue(first[0].startswith("rb_"))

    async def test_duplicate_capture_is_idempotent_and_conflict_is_logged(self):
        msg = SimpleNamespace(id=808, date=None)
        with self.on():
            self.assertTrue(capture.capture_sent(sent_message=msg, chat_id=5, session_factory=self.sf, decision_id="pd_1"))
            await self.drain()
            self.assertTrue(capture.capture_sent(sent_message=msg, chat_id=5, session_factory=self.sf, decision_id="pd_1"))
            await self.drain()
            self.assertEqual(len(await self.rows()), 1)
            self.state["t"] = T_SEND + timedelta(hours=1)                 # same Telegram message, different content
            with self.assertLogs("ares_response_boundary", level="ERROR") as lg:
                capture.capture_sent(sent_message=msg, chat_id=5, session_factory=self.sf, decision_id="pd_1")
                await self.drain()
        self.assertIn("conflict", lg.output[0])
        self.assertEqual(len(await self.rows()), 1)


class MainIntegrationStaticTests(unittest.TestCase):
    def test_diff_is_minimal_and_placed_after_the_send(self):
        self.assertEqual(MAIN_SRC.count("ares_response_boundary"), 1)          # one import
        self.assertIn("async def send_humanized(event, text, user_id, decision_id=None):", MAIN_SRC)
        i_send = MAIN_SRC.index("_sent_msg = await event.reply(part)")
        i_ok = MAIN_SRC.index("_ares_boundary_sent(sent_message=_sent_msg", i_send)
        i_fail = MAIN_SRC.index("_ares_boundary_failed(chat_id=user_id", i_send)
        self.assertLess(i_send, i_fail)
        self.assertLess(i_send, i_ok)                                          # boundary only after the Telegram call
        # fallback def + send_humanized + (phase 5M) the two fixed-trigger branches and the follow-up send: each right after its own send
        self.assertEqual(MAIN_SRC.count("_ares_boundary_sent("), 5)
        self.assertEqual(MAIN_SRC.count("_ares_boundary_failed("), 2)

    def test_decision_id_only_passed_from_the_llm_reply_branch(self):
        self.assertEqual(MAIN_SRC.count("decision_id=_decision_id,\n            )"), 1)
        calls = [m.start() for m in re.finditer(r"await send_humanized\(", MAIN_SRC)]
        self.assertEqual(len(calls), 2)                                        # the other call site is untouched (unlinked)
        self.assertIn("await send_humanized(event, reply, event.sender_id)", MAIN_SRC)

    def test_hooks_cannot_raise_into_the_send_loop(self):
        tree = ast.parse(MAIN_SRC)
        fn = next(n for n in tree.body if isinstance(n, ast.AsyncFunctionDef) and n.name == "send_humanized")
        names = {n.func.id for n in ast.walk(fn) if isinstance(n, ast.Call) and isinstance(n.func, ast.Name)}
        self.assertTrue({"_ares_boundary_sent", "_ares_boundary_failed"} <= names)
        self.assertEqual(sum(1 for n in ast.walk(fn) if isinstance(n, ast.Await)),
                         6 - 1)  # awaits: answer_chat_action x3, type_with_delay, reply, asyncio.sleep (no new awaits added)

    def test_only_main_references_the_package(self):
        hits = []
        for p in ROOT.rglob("*.py"):
            parts = p.relative_to(ROOT).parts
            if parts[0] in ("tests", "_archive_old_backups", "_trash", "ares_backups", "backups", "session", "ares_response_boundary") \
                    or parts[0].startswith("backup_") or p.name == "main.py":
                continue
            if "ares_response_boundary" in p.read_text(encoding="utf-8", errors="ignore"):
                hits.append(str(p.relative_to(ROOT)))
        self.assertEqual(hits, [])


class SafetyTests(unittest.TestCase):
    PKG = ROOT / "ares_response_boundary"
    BANNED = {"main", "telethon", "fastapi", "starlette", "aiohttp", "httpx", "requests", "socket", "urllib", "pickle",
              "subprocess", "random", "uuid", "openai", "anthropic", "ares_decisions", "ares_shadow", "ares_osint",
              "ares_attribution", "ares_outcomes", "ares_evidence.fusion", "ares_programs", "scout", "client_state",
              "language_layer"}
    PURE = ("contract.py", "recorder.py")

    def test_imports_everywhere(self):
        for f in self.PKG.glob("*.py"):
            for n in ast.walk(ast.parse(f.read_text(encoding="utf-8"))):
                mods = ([a.name for a in n.names] if isinstance(n, ast.Import) else [n.module or ""] if isinstance(n, ast.ImportFrom) else [])
                for m in mods:
                    self.assertNotIn(m.split(".")[0], self.BANNED, f"{f.name}: {m}")
                    self.assertNotIn(m, self.BANNED, f"{f.name}: {m}")
                if isinstance(n, ast.Call):
                    fn = n.func
                    name = fn.id if isinstance(fn, ast.Name) else fn.attr if isinstance(fn, ast.Attribute) else ""
                    self.assertNotIn(name, {"eval", "exec", "open", "uuid4", "random"}, f"{f.name}:{name}")

    def test_pure_layers_have_no_network_db_or_clock(self):
        for name in self.PURE + ("repository.py",):
            src = (self.PKG / name).read_text(encoding="utf-8")
            tree = ast.parse(src)
            mods = {(a.name if isinstance(n, ast.Import) else n.module or "").split(".")[0]
                    for n in ast.walk(tree) if isinstance(n, (ast.Import, ast.ImportFrom)) for a in (n.names if isinstance(n, ast.Import) else [n])}
            if name != "repository.py":
                self.assertFalse(mods & {"sqlalchemy", "asyncio", "os", "time"}, f"{name}: {mods}")
            for n in ast.walk(tree):
                if isinstance(n, ast.Call):
                    f = n.func
                    nm = f.id if isinstance(f, ast.Name) else f.attr if isinstance(f, ast.Attribute) else ""
                    self.assertNotIn(nm, {"now", "utcnow", "today", "time", "fromtimestamp", "monotonic"}, f"{name}:{nm}")

    def test_single_clock_read_lives_in_capture_and_is_injectable(self):
        src = (self.PKG / "capture.py").read_text(encoding="utf-8")
        self.assertEqual(src.count("datetime.now("), 1)
        self.assertIn("(clock or _utcnow)()", src)

    def test_contract_layer_import_is_db_and_runtime_free(self):
        import subprocess
        import sys
        code = ("import sys, ares_response_boundary.contract, ares_response_boundary.recorder, ares_response_boundary.capture;"
                "bad=[m for m in ('main','telethon','sqlalchemy','fastapi','requests','httpx','ares_decisions','ares_shadow',"
                "'ares_osint','ares_attribution','ares_outcomes') if m in sys.modules]; print(bad); sys.exit(1 if bad else 0)")
        r = subprocess.run([sys.executable, "-c", code], cwd=str(ROOT), capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)

    def test_attribution_untouched(self):
        rules = (ROOT / "ares_attribution" / "rules.py").read_text(encoding="utf-8")
        self.assertIn("FOLLOWUP_FIRST_DELAY_SECONDS = 12 * 3600", rules)
        self.assertNotIn("response_boundary", rules)


if __name__ == "__main__":
    unittest.main()
