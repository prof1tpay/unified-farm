"""Phase 5M: decision records for the follow-up and fixed-trigger branches (observability only)."""
import ast
import asyncio
import json
import os
import re
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

from ares_attribution.contract import Relationship as R
from ares_attribution.rules_v2 import BoundaryRef, attribute_all_v2
from ares_decisions import migrate as dec_migrate, recorder, store
from ares_decisions.branches import BRANCH_PATHS, record_branch_decision
from ares_outcomes import migrate as out_migrate
from ares_outcomes.contracts import Outcome
from ares_response_boundary import capture as rb_capture, migrate as rb_migrate
from ares_response_boundary.repository import ResponseBoundaryRepository
from ares_uplift.evaluator import UpliftData
from ares_uplift.policy import DEFAULT_POLICY

ROOT = Path(__file__).resolve().parents[2]
MAIN = (ROOT / "main.py").read_text(encoding="utf-8")
CS = {"stage": "new", "conversation": {"intent": "question", "sentiment": 0.7, "messages_count": 3, "last_message": "SECRET TEXT"},
      "identity": {"region": "MX", "name": "SECRET NAME"}}
T0 = datetime(2026, 10, 2, 12, 0, tzinfo=timezone.utc)


class Base(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.engine = create_async_engine("sqlite+aiosqlite://", poolclass=StaticPool)
        for m in (dec_migrate, out_migrate, rb_migrate):
            await m.ensure_schema(self.engine)
        self.sf = async_sessionmaker(self.engine, expire_on_commit=False)
        recorder._seen.clear()
        recorder._state.update(fails=0, paused_until=0.0)
        rb_capture._state.update(fails=0, paused_until=0.0)
        self.env = mock.patch.dict(os.environ, {"ARES_DECISION_LEDGER_ENABLED": "true"})
        self.env.start()
        for k in ("ARES_RESPONSE_BOUNDARY_ENABLED", "ARES_DECISION_EVIDENCE_ENABLED", "ARES_UPLIFT_SHADOW_ENABLED"):
            os.environ.pop(k, None)

    async def asyncTearDown(self):
        self.env.stop()
        await self.engine.dispose()

    async def drain(self):
        while recorder._tasks or rb_capture._tasks:
            await asyncio.gather(*list(recorder._tasks), *list(rb_capture._tasks), return_exceptions=True)

    async def rows(self):
        async with self.sf() as s:
            return (await s.execute(select(store.production_decisions).order_by(store.production_decisions.c.created_at))).mappings().all()


class RecorderBranchTests(Base):
    def test_default_record_is_unchanged_for_the_llm_path(self):
        a = recorder.build_decision(chat_id=1, message_id=2, now=T0, regime="casual", trigger="safety")
        b = recorder.build_decision(chat_id=1, message_id=2, now=T0, regime="casual", trigger="safety", decision_path="llm_reply", extra_metadata={"x": 1})
        self.assertEqual(a.decision_path, "llm_reply")
        self.assertEqual({k: v for k, v in a.to_dict().items() if k != "decision_id"}, {k: v for k, v in b.to_dict().items() if k != "decision_id"})
        self.assertIn("only the LLM reply path", a.metadata["decision_path_note"])
        self.assertNotIn("branch", a.metadata)                                      # extra metadata is ignored on the LLM path

    def test_branch_decision_content(self):
        d = recorder.build_decision(chat_id=7, message_id=None, now=T0, decision_path="followup", extra_metadata={"followup_stage": 2})
        self.assertEqual((d.decision_path, d.chat_id, d.message_id, d.regime, d.model, d.flow_version, d.trigger), ("followup", 7, None, None, None, None, None))
        self.assertEqual(d.metadata["branch"], {"followup_stage": 2})
        self.assertIn("regime", d.metadata["unavailable"])                          # not filled with look-alike values
        self.assertIn("branch decision 'followup'", d.metadata["decision_path_note"])
        self.assertEqual(d.decision_id[:3], "pd_")
        for bad in ("", "x" * 33, None, 5):
            with self.assertRaises(ValueError):
                recorder.build_decision(chat_id=1, message_id=1, decision_path=bad)

    async def test_branch_helper_records_through_the_existing_ledger(self):
        did = record_branch_decision("fixed_trigger", session_factory=self.sf, chat_id=5, message_id=77, trigger="fraud", client_state=CS)
        await self.drain()
        (row,) = await self.rows()
        self.assertEqual((row["decision_id"], row["decision_path"], row["chat_id"], row["message_id"], row["trigger"], row["regime"], row["model"]),
                         (did, "fixed_trigger", 5, 77, "fraud", None, None))
        self.assertEqual(row["client_state_snapshot"]["stage"], "new")              # pre-action snapshot, whitelisted fields only
        self.assertNotIn("SECRET", json.dumps({k: str(v) for k, v in dict(row).items()}))
        self.assertEqual(BRANCH_PATHS, ("fixed_trigger", "followup", "followup_holdout"))

    async def test_no_duplicate_decision_for_the_same_inbound_message(self):
        a = record_branch_decision("fixed_trigger", session_factory=self.sf, chat_id=5, message_id=77, trigger="how_much")
        b = record_branch_decision("fixed_trigger", session_factory=self.sf, chat_id=5, message_id=77, trigger="how_much")
        await self.drain()
        self.assertEqual(a, b)                                                       # in-process retry: same id, no second record
        self.assertEqual(len(await self.rows()), 1)

    async def test_each_followup_is_its_own_decision(self):
        ids = [record_branch_decision("followup", session_factory=self.sf, chat_id=5, extra_metadata={"followup_stage": n}) for n in (1, 2, 3)]
        await self.drain()
        self.assertEqual(len(set(ids)), 3)
        self.assertEqual({r["decision_path"] for r in await self.rows()}, {"followup"})
        self.assertEqual(len(await self.rows()), 3)

    async def test_off_unknown_path_and_failures_never_raise_or_block(self):
        with mock.patch.dict(os.environ, {"ARES_DECISION_LEDGER_ENABLED": "false"}):
            self.assertIsNone(record_branch_decision("followup", session_factory=self.sf, chat_id=5))
        self.assertIsNone(record_branch_decision("insult_block", session_factory=self.sf, chat_id=5))     # not a recorded branch
        self.assertIsNone(record_branch_decision("llm_reply", session_factory=self.sf, chat_id=5))        # the LLM path has its own recorder
        for bad in (dict(chat_id="x"), dict(chat_id=None)):
            self.assertIsNone(record_branch_decision("followup", session_factory=self.sf, **bad))
        class Boom:
            def __call__(self):
                raise RuntimeError("db down")
        with self.assertLogs("ares_decisions", level="ERROR"):
            did = record_branch_decision("followup", session_factory=Boom(), chat_id=5)       # id is still returned; persistence fails in the background
            await self.drain()
        self.assertTrue(did is None or did.startswith("pd_"))
        self.assertEqual(await self.rows(), [])


class FollowupFullPathTests(Base):
    """decision_id -> action -> response boundary -> outcome -> attribution -> sample, on a real (sqlite) schema, new traffic only."""

    async def test_followup_full_observable_path(self):
        llm = recorder.record_production_decision(session_factory=self.sf, chat_id=5, message_id=10, regime="casual", client_state=CS)
        await self.drain()
        fu = record_branch_decision("followup", session_factory=self.sf, chat_id=5, extra_metadata={"followup_stage": 1})
        await self.drain()
        rows = {r["decision_id"]: r for r in await self.rows()}
        self.assertEqual({rows[llm]["decision_path"], rows[fu]["decision_path"]}, {"llm_reply", "followup"})
        # the follow-up message is sent -> boundary linked to the follow-up decision only
        with mock.patch.dict(os.environ, {"ARES_RESPONSE_BOUNDARY_ENABLED": "true"}):
            sent_at = (await self.rows())[-1]["created_at"].replace(tzinfo=timezone.utc) + timedelta(seconds=2)
            rb_capture.capture_sent(sent_message=SimpleNamespace(id=9001, date=None), chat_id=5, decision_id=fu, session_factory=self.sf,
                                    clock=lambda: sent_at)
            await self.drain()
        bs = await ResponseBoundaryRepository(self.sf).get_by_decision_id(fu)
        self.assertEqual((len(bs), bs[0].telegram_message_id, bs[0].decision_id, bs[0].is_boundary), (1, 9001, fu, True))
        self.assertEqual(await ResponseBoundaryRepository(self.sf).get_by_decision_id(llm), ())
        # the user answers after the follow-up: attributed to the follow-up decision, not to the earlier LLM decision
        from ares_attribution.contract import DecisionRef, Interruption
        refs = [DecisionRef(r["decision_id"], r["chat_id"], r["created_at"].replace(tzinfo=timezone.utc)) for r in rows.values()]
        llm_at, fu_at = (rows[x]["created_at"].replace(tzinfo=timezone.utc) for x in (llm, fu))
        llm_end = llm_at + (fu_at - llm_at) / 2                                      # the earlier reply was sent before the follow-up was decided
        boundaries = [BoundaryRef("rb_llm", llm, 5, llm_end, "SENT", True), BoundaryRef(bs[0].response_boundary_id, fu, 5, bs[0].sent_at, "SENT", True)]
        ints = [Interruption("FOLLOWUP", 5, rows[fu]["created_at"].replace(tzinfo=timezone.utc), fu)]
        out = Outcome(outcome_id="o1", decision_id=None, chat_id=5, observed_at=bs[0].sent_at + timedelta(minutes=5), outcome_type="CONTINUED",
                      value=None, confidence=None, source="TELEGRAM_EVENT", metadata={})
        (res,) = attribute_all_v2([out], refs, boundaries, interruptions=ints)
        self.assertEqual((res.relationship, res.decision_id), (R.ATTRIBUTED, fu))
        # without the interruption the same outcome would be ambiguous: the follow-up supersedes the earlier decision only via the recorded decision
        (amb,) = attribute_all_v2([out], refs, boundaries)
        self.assertEqual(amb.relationship, R.AMBIGUOUS)

    async def test_own_interruption_never_removes_the_followup_decision(self):
        from ares_attribution.contract import DecisionRef, Interruption
        fu = DecisionRef("pd_fu", 5, T0)
        b = [BoundaryRef("rb_fu", "pd_fu", 5, T0 + timedelta(seconds=3), "SENT", True)]
        out = Outcome(outcome_id="o1", decision_id=None, chat_id=5, observed_at=T0 + timedelta(minutes=5), outcome_type="CONTINUED", value=None,
                      confidence=None, source="TELEGRAM_EVENT", metadata={})
        own = Interruption("FOLLOWUP", 5, T0 + timedelta(seconds=4), "pd_fu")          # e.g. the event written just after the send
        foreign = Interruption("FOLLOWUP", 5, T0 + timedelta(seconds=4))
        self.assertEqual(attribute_all_v2([out], [fu], b, interruptions=[own])[0].relationship, R.ATTRIBUTED)
        self.assertEqual(attribute_all_v2([out], [fu], b, interruptions=[foreign])[0].reason, "decision_interrupted")

    async def test_provider_derives_interruptions_from_branch_decisions_without_duplicates(self):
        from ares_uplift.provider import SqlUpliftProvider
        async with self.engine.begin() as c:
            await c.execute(text("CREATE TABLE ai_activity (id integer primary key, user_id bigint, event_type text, created_at timestamp)"))
            for t in (T0 - timedelta(days=2), T0 + timedelta(minutes=1)):             # a historic event and one after coverage began
                await c.execute(text("INSERT INTO ai_activity (user_id, event_type, created_at) VALUES (5, 'followup_sent', :t)"), {"t": t.replace(tzinfo=None)})
            await c.execute(text("INSERT INTO ai_activity (user_id, event_type, created_at) VALUES (5, 'insult_block', :t)"), {"t": (T0 + timedelta(minutes=2)).replace(tzinfo=None)})
            await c.execute(text("INSERT INTO production_decisions (decision_id, chat_id, message_id, created_at, decision_path, metadata) VALUES "
                                 "('pd_fu', 5, NULL, :t, 'followup', '{}')"), {"t": T0.replace(tzinfo=None)})
        data = await SqlUpliftProvider(self.sf, assume_utc_naive=True).load()
        got = sorted((i.kind.value, i.observed_at, i.source_decision_id) for i in data.interruptions)
        self.assertEqual(got, [("FOLLOWUP", T0 - timedelta(days=2), None), ("FOLLOWUP", T0, "pd_fu"), ("INSULT_BLOCK", T0 + timedelta(minutes=2), None)])
        self.assertEqual(data.decisions[0]["decision_path"], "followup")


class MainBranchHookTests(unittest.TestCase):
    """The hooks are placed before/after the existing sends and nothing else moved (static checks on main.py)."""
    TREE = ast.parse(MAIN)

    def fn(self, name):
        return next(n for n in ast.walk(self.TREE) if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.name == name)

    def src(self, name):
        return ast.get_source_segment(MAIN, self.fn(name))

    def test_single_import_and_one_record_per_branch(self):
        self.assertEqual(MAIN.count("ares_decisions.branches"), 1)
        self.assertEqual(MAIN.count('_ares_branch_record(\n'), 2)                      # fixed_trigger + followup call sites
        on = self.src("on_message")
        self.assertEqual(on.count('_ares_branch_record('), 1)
        self.assertEqual(self.src("_followup_worker_tick").count('_ares_branch_record('), 1)

    def test_fixed_branch_records_before_any_send_and_links_the_boundary(self):
        on = self.src("on_message")
        i_rec = on.index('_ares_branch_record(')
        i_branch = on.index("if trigger and is_fixed_trigger(trigger):")
        i_sleep, i_td = on.index("await asyncio.sleep(60)"), on.index("await type_with_delay(event, fixed_reply)")
        self.assertTrue(i_branch < i_rec < i_sleep < i_td)                              # decided before the 60 s pause and the typing delay
        self.assertIn('"fixed_trigger", session_factory=SessionLocal, chat_id=chat_id, message_id=message_id', on)
        self.assertIn("trigger=trigger", on[i_rec:i_rec + 400])
        self.assertEqual(on.count("_fx_msg = await event.reply("), 4)                   # 3 fraud sites + the regular fixed reply
        self.assertEqual(on.count("_ares_boundary_sent(sent_message=_fx_msg"), 2)       # one hook per branch, after the replies
        for hook in [m.start() for m in re.finditer(r"_ares_boundary_sent\(sent_message=_fx_msg", on)]:
            self.assertIn("decision_id=_fx_decision", on[hook:hook + 200])
            self.assertTrue(on.rfind("await event.reply(", 0, hook) != -1)              # the hook follows a reply in the source
        # nothing about the replies themselves changed: same calls, same order, same text sources
        for needle in ('get_fixed_response("fraud")', "get_fixed_response(trigger)", "strip_emojis(", "fix_punctuation(", "_followup_reset(chat_id)",
                       'summary="fixed:fraud_license"', 'summary=f"fixed:{trigger}"'):
            self.assertIn(needle, on)
        self.assertLess(on.index('get_fixed_response("fraud")'), on.index("get_fixed_response(trigger)"))

    def test_followup_records_before_the_send_and_hooks_after_the_send_block(self):
        fu = self.src("_followup_worker_tick")
        i_rec = fu.index('_ares_branch_record(')
        self.assertLess(fu.index("text = _FOLLOWUP_TEXTS[next_stage]"), i_rec)
        self.assertLess(i_rec, fu.index("client.send_file("))
        self.assertEqual(fu.count("_fu_msg = await client."), 4)                         # all four send sites keep their calls
        hook = fu.index("_ares_boundary_sent(sent_message=_fu_msg")
        self.assertGreater(hook, fu.index("_fu_msg = await client.send_message(user.id, text)\n\n"))
        self.assertLess(hook, fu.index('stats["sent"] += 1'))
        self.assertIn("decision_id=_fu_decision", fu[hook:hook + 200])
        self.assertIn('extra_metadata={"followup_stage": next_stage}', fu)
        self.assertEqual(fu.count("record_event("), 1)                                    # the existing event is still written

    def test_hooks_are_failsafe_and_add_no_new_awaits_on_the_send_path(self):
        for name in ("on_message", "_followup_worker_tick"):
            body = self.src(name)
            for call in re.findall(r"(?<!def )_ares_(?:branch_record|boundary_sent)\(", body):
                self.assertNotIn("await " + call, body)                                    # sync, non-blocking hooks
        self.assertIn("def _ares_branch_record(*_a, **_k):\n        return None", MAIN)          # missing package -> no-op

    def test_nothing_else_in_production_uses_the_branch_helper(self):
        for f in (ROOT / "ares_decisions").glob("*.py"):
            if f.name not in ("branches.py",):
                self.assertNotIn("record_branch_decision", f.read_text(encoding="utf-8"), f.name)


class BranchSafetyTests(unittest.TestCase):
    def test_helper_is_pure_observation(self):
        src = (ROOT / "ares_decisions" / "branches.py").read_text(encoding="utf-8")
        for n in ast.walk(ast.parse(src)):
            mods = ([a.name for a in n.names] if isinstance(n, ast.Import) else [n.module or ""] if isinstance(n, ast.ImportFrom) else [])
            for m in mods:
                self.assertNotIn(m.split(".")[0], {"main", "telethon", "requests", "httpx", "openai", "anthropic", "random", "ares_uplift",
                                                   "ares_attribution", "ares_shadow", "ares_osint"}, m)
        for w in ("send_", "reply(", "now(", "uuid"):
            self.assertNotIn(w, src)


if __name__ == "__main__":
    unittest.main()
