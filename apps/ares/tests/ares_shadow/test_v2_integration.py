import json
import os
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from sqlalchemy import select, text

from ares_sociopath import adapter as SA, to_evidence
from ares_shadow import arbiter, contract, hook, store
from ares_shadow import signals as S
from tests.ares_shadow.test_shadow import Base, make_cs, make_user

NEW_COLS = ("reply_classification", "classifier_version", "lead_score", "lead_score_detail", "scorer_version",
            "osint_evidence_refs")
PROFILES = json.dumps([{"Platform": "github", "URL": "https://github.com/someone"},
                       {"Platform": "twitter", "URL": "https://x.com/someone", "IsGuess": True, "Confidence": 0.9}])


class TestV2(Base):
    async def rows(self):
        async with self.sf() as s:
            return (await s.execute(select(store.shadow_decisions).order_by(store.shadow_decisions.c.id))).mappings().all()

    async def test_persists_reply_class_and_score_without_text(self):
        self.assertTrue(self.sched(msg=1)); await self.drain()
        (r,) = await self.rows()
        self.assertEqual(r["contract_version"], "shadow-contract-4")
        self.assertEqual(r["classifier_version"], "reply-class-1")
        self.assertEqual(r["scorer_version"], "lead-score-1")
        self.assertIn(r["reply_classification"]["classification"], ("OTHER", "QUESTION", "POSITIVE", "NOT_NOW"))
        self.assertTrue(0 <= r["lead_score"] <= 100)
        self.assertIn("score_components", r["lead_score_detail"])
        self.assertIsNone(r["osint_evidence_refs"])            # sociopath off -> nullable stays NULL
        self.assertNotIn("SECRET TEXT", str(dict(r)))

    async def test_message_text_drives_class_but_is_not_stored(self):
        async def load(sf, chat_id, hist):
            return [S.Turn("assistant", "te animas?", 1), S.Turn("user", "es muy caro, mi tel 5512345678", 2)]
        with mock.patch.object(hook, "_load_turns", load):
            self.sched(msg=1); await self.drain()
        (r,) = await self.rows()
        self.assertEqual(r["reply_classification"]["classification"], "PRICING_OBJECTION")
        self.assertEqual(r["reply_classification"]["objection_type"], "price")
        self.assertNotIn("5512345678", str(dict(r)))

    async def test_dedup_and_restart_idempotent(self):
        self.sched(msg=1); await self.drain()
        hook._seen.clear(); store._ready.clear()               # simulated restart
        self.sched(msg=1); await self.drain()
        self.assertEqual(await self.count(), 1)

    async def test_legacy_table_gets_new_nullable_columns(self):
        async with self.engine.begin() as c:
            await c.execute(text("CREATE TABLE shadow_decisions (id INTEGER PRIMARY KEY, decision_id VARCHAR(40) NOT NULL UNIQUE,"
                                 " chat_id BIGINT NOT NULL, message_id BIGINT NOT NULL, created_at TIMESTAMP, state_snapshot JSON NOT NULL,"
                                 " candidate_actions JSON NOT NULL, chosen_action VARCHAR(32) NOT NULL, chosen_rule VARCHAR(128),"
                                 " wait_baseline JSON NOT NULL, decision_status VARCHAR(24) NOT NULL, shadow_mode BOOLEAN NOT NULL,"
                                 " model_name VARCHAR(64) NOT NULL, model_version VARCHAR(32) NOT NULL, analyzer_version VARCHAR(32) NOT NULL,"
                                 " code_version VARCHAR(64) NOT NULL, production_regime VARCHAR(16),"
                                 " production_action_proxy VARCHAR(32), reply_chars INTEGER, contradiction JSON, momentum JSON,"
                                 " next_best_question JSON, deposit_path JSON)"))
            await c.execute(text("INSERT INTO shadow_decisions (decision_id, chat_id, message_id, state_snapshot, candidate_actions,"
                                 " chosen_action, wait_baseline, decision_status, shadow_mode, model_name, model_version,"
                                 " analyzer_version, code_version) VALUES ('old',1,1,'{}','[]','WAIT','{}','x',1,'m','1','a','c')"))
        await store.ensure_table(self.sf)
        (r,) = await self.rows()
        for c in NEW_COLS:
            self.assertIn(c, r.keys()); self.assertIsNone(r[c])

    async def test_sociopath_disabled_by_default_changes_nothing(self):
        with mock.patch.object(SA, "_run") as run_cli, mock.patch("asyncio.create_subprocess_exec") as sp:
            self.sched(msg=1, user=make_user(username="someone")); await self.drain()
        run_cli.assert_not_called(); sp.assert_not_called()
        (r,) = await self.rows()
        self.assertIsNone(r["osint_evidence_refs"])
        self.assertFalse(any(k.startswith("profile.") for k in r["canonical_state"]))

    async def test_sociopath_enabled_goes_through_arbiter_and_stores_refs_only(self):
        exe = os.path.join(tempfile.mkdtemp(), "sociopath"); Path(exe).write_text("#!/bin/sh\n"); os.chmod(exe, 0o755)
        async def fake(argv): return PROFILES
        env = {SA.ENABLED_ENV: "true", SA.BIN_ENV: exe, "ARES_SHADOW_ENABLED": "true"}
        with mock.patch.dict(os.environ, env), mock.patch.object(SA, "_run", fake):
            self.sched(msg=1, user=make_user(username="someone")); await self.drain()
        (r,) = await self.rows()
        refs = r["osint_evidence_refs"]
        self.assertEqual({x["platform"] for x in refs}, {"github", "twitter"})
        self.assertNotIn("someone", str(refs)); self.assertNotIn("http", str(refs))
        cs = r["canonical_state"]
        self.assertNotIn("someone", json.dumps(cs))                          # no URL / handle in the shadow row
        self.assertEqual(cs["profile.github"]["status"], "resolved")
        self.assertEqual(cs["profile.twitter"]["status"], "unresolved")     # guess-only is never confirmed
        self.assertEqual(cs["profile.twitter"]["reason"], "guess_only")

    async def test_sociopath_failure_never_loses_the_shadow_record(self):
        exe = os.path.join(tempfile.mkdtemp(), "sociopath"); Path(exe).write_text("#!/bin/sh\n"); os.chmod(exe, 0o755)
        async def boom(argv): raise RuntimeError("down")
        with mock.patch.dict(os.environ, {SA.ENABLED_ENV: "true", SA.BIN_ENV: exe}), mock.patch.object(SA, "_run", boom):
            self.sched(msg=1, user=make_user(username="someone")); await self.drain()
        (r,) = await self.rows()
        self.assertIsNone(r["osint_evidence_refs"]); self.assertIsNotNone(r["lead_score"])


class TestArbiterIntegration(unittest.TestCase):
    NOW = datetime(2026, 10, 3, tzinfo=timezone.utc)

    def test_guess_only_unresolved_confirmed_resolves(self):
        ps = SA.parse_output(PROFILES)
        items = arbiter.items_from_evidence(to_evidence(ps, 1, None, self.NOW))
        d = arbiter.arbitrate("profile.twitter", items["profile.twitter"], self.NOW)
        self.assertEqual((d.status, d.reason), ("unresolved", "guess_only"))
        g = arbiter.arbitrate("profile.github", items["profile.github"], self.NOW)
        self.assertEqual((g.status, g.value), ("resolved", arbiter.url_token("https://github.com/someone")))

    def test_guess_does_not_outvote_confirmed(self):
        confirmed = SA.parse_output('[{"Platform":"github","URL":"https://github.com/a"}]')
        guess = SA.parse_output('[{"Platform":"github","URL":"https://github.com/b","IsGuess":true,"Confidence":0.6}]')
        items = arbiter.items_from_evidence(to_evidence(confirmed + guess, 1, None, self.NOW))["profile.github"]
        d = arbiter.arbitrate("profile.github", items, self.NOW)
        self.assertTrue(d.contradiction)
        self.assertIn(d.status, ("resolved", "unresolved"))
        if d.status == "resolved":
            self.assertEqual(d.value, arbiter.url_token("https://github.com/a"))
