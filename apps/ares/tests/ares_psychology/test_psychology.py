import ast
import asyncio
import dataclasses
import json
import os
import time
import unittest
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import httpx
from fastapi import FastAPI, Header, HTTPException
from sqlalchemy import insert, select, text
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

from ares_decisions import migrate as dec_migrate, recorder, store as dec_store
from ares_psychology import api as papi, classifier as C, engine, migrate, registry as REG, safety, shadow, store as pstore
from ares_psychology.contracts import (Avoid, ContractError, Domain, EvidenceLevel, KnowledgeCard, PsychologicalAssessment, Resistance, Role, SafetyFlag,
                                      Signals, SourceType, State, Strategy, Uncertainty)
from ares_psychology.repository import PsychologyConflict, PsychologyRepository
from ares_psychology.strategy import PLAN

ROOT = Path(__file__).resolve().parents[2]
MAIN_SRC = (ROOT / "main.py").read_text(encoding="utf-8")
T0 = datetime(2026, 10, 2, 12, 0, tzinfo=timezone.utc)
HARD = lambda **k: engine.assess(Signals(**k), regime="hard")


def card(**kw):
    base = dict(principle_id="x.y", version=1, domain=Domain.TRUST, principle="p", mechanism="m", description="d", applicability=("resistance:trust_concern",),
                contraindications=("c",), expected_effect="e", candidate_strategies=(Strategy.BUILD_TRUST,), evidence_level=EvidenceLevel.MIXED,
                population="pop", source="src", source_type=SourceType.REVIEW, limitations=("l",))
    return KnowledgeCard(**{**base, **kw})


class ContractTests(unittest.TestCase):
    def test_assessment_roundtrip_and_strictness(self):
        a = HARD(blocker="TRUST_CONCERN", intent="objection", stage="OBJECTION", sentiment=0.3)
        d = a.to_dict()
        self.assertEqual(PsychologicalAssessment.from_dict(json.loads(json.dumps(d))), a)
        for bad in ({**d, "extra": 1}, {k: v for k, v in d.items() if k != "why"}, {**d, "recommended_strategy": "WRITE_TEXT"}, {**d, "confidence": 7}, [], None):
            with self.assertRaises(ContractError):
                PsychologicalAssessment.from_dict(bad)
        self.assertEqual(set(d), {"assessment_id", "client_state", "detected_mechanisms", "relevant_principles", "psychological_state", "uncertainty", "trust_signal",
                                  "resistance_type", "recommended_strategy", "alternative_strategy", "avoid_strategies", "confidence", "evidence_level",
                                  "knowledge_version", "knowledge_fingerprint", "engine_version", "strategy_version", "safety_flags", "why", "contract_version"})

    def test_unknown_state_cannot_carry_high_confidence(self):
        d = HARD(sentiment=0.5).to_dict()
        d["confidence"] = 0.9
        with self.assertRaises(ContractError):
            PsychologicalAssessment.from_dict(d)

    def test_strategy_vocabulary_is_the_required_set_and_has_no_text(self):
        self.assertEqual({s.value for s in Strategy}, {"CLARIFY", "REDUCE_UNCERTAINTY", "BUILD_TRUST", "ASK_DIAGNOSTIC_QUESTION", "ADDRESS_OBJECTION", "SIMPLIFY_CHOICE",
                                                      "PROVIDE_EVIDENCE", "REPAIR_TRUST", "SLOW_DOWN", "CONTINUE_NORMAL_FLOW"})
        for s in Strategy:
            self.assertTrue(s.value.isupper() and " " not in s.value)
        a = HARD(blocker="TRUST_CONCERN", intent="objection")
        self.assertNotIn("reply", json.dumps(a.to_dict()).lower().replace("reply_", ""))


class KnowledgeTests(unittest.TestCase):
    def test_registry_is_valid_and_covers_every_domain_and_level(self):
        cards = REG.REGISTRY.all()
        self.assertGreaterEqual(len(cards), 20)
        self.assertEqual({c.domain for c in cards}, set(Domain))
        self.assertEqual({c.evidence_level for c in cards}, set(EvidenceLevel))              # established, mixed, theoretical, hypothesis all used honestly
        for c in cards:
            c.validate()
            self.assertTrue(c.source.strip() and c.population.strip() and c.limitations and c.contraindications and c.applicability, c.key)
            self.assertRegex(c.source, r"\(?(19|20)\d\d\)?", c.key)                           # a dated citation, not a slogan

    def test_roles_and_evidence_constraints(self):
        for c in REG.REGISTRY.all():
            if c.evidence_level is EvidenceLevel.HYPOTHESIS:
                self.assertIs(c.role, Role.NOT_ADOPTED, c.key)
            if c.domain is Domain.MANIPULATION:
                self.assertIsNot(c.role, Role.STRATEGY_INPUT, c.key)
            if c.role is not Role.STRATEGY_INPUT:
                self.assertEqual(c.candidate_strategies, (), c.key)
        self.assertTrue(REG.REGISTRY.by_domain(Domain.MANIPULATION))
        for bad in (dict(limitations=()), dict(evidence_level=EvidenceLevel.HYPOTHESIS), dict(domain=Domain.MANIPULATION), dict(version=0), dict(source=" "),
                    dict(role=Role.RECOGNITION_ONLY), dict(candidate_strategies=()), dict(contraindications=())):
            with self.assertRaises(ContractError, msg=str(bad)):
                card(**bad).validate()

    def test_unknown_applicability_tag_and_duplicates_rejected(self):
        full = list(REG.REGISTRY.all())
        with self.assertRaises(ContractError):
            REG.KnowledgeRegistry(full + [card(principle_id="z.z", applicability=("resistance:bogus",))])
        with self.assertRaises(ContractError):
            REG.KnowledgeRegistry(full + [full[0]])
        with self.assertRaises(ContractError):
            REG.KnowledgeRegistry([c for c in full if c.domain is not Domain.NEGOTIATION])


class VersioningTests(unittest.TestCase):
    def test_manifest_pins_every_card(self):
        self.assertEqual(REG.verify_manifest(), [])
        self.assertEqual(set(REG.load_manifest()["cards"]), set(REG.REGISTRY.manifest()))
        self.assertEqual(REG.load_manifest()["knowledge_version"], "psychology.v1")

    def test_changing_a_card_in_place_is_detected_but_a_new_version_is_fine(self):
        cards = list(REG.REGISTRY.all())
        edited = [dataclasses.replace(cards[0], description=cards[0].description + " (edited)")] + cards[1:]
        self.assertEqual(REG.verify_manifest(REG.KnowledgeRegistry(edited)), [f"changed without a new version: {cards[0].key}"])
        v2 = dataclasses.replace(cards[0], version=2, description="new wording")
        self.assertEqual(REG.verify_manifest(REG.KnowledgeRegistry(cards + [v2])), [])      # old version stays interpretable
        self.assertEqual(REG.verify_manifest(REG.KnowledgeRegistry(cards[1:])), [f"removed: {cards[0].key}"])
        self.assertNotEqual(REG.KnowledgeRegistry(cards + [v2]).fingerprint(), REG.REGISTRY.fingerprint())

    def test_assessment_records_versions_and_id_depends_on_them(self):
        a = HARD(blocker="TRUST_CONCERN", intent="objection")
        self.assertEqual((a.knowledge_version, a.engine_version, a.strategy_version, a.knowledge_fingerprint),
                         ("psychology.v1", "psychology-engine.v1", "strategy.v1", REG.REGISTRY.fingerprint()))
        cards = list(REG.REGISTRY.all())
        other = REG.KnowledgeRegistry(cards + [dataclasses.replace(cards[0], version=2)])
        b = engine.assess(Signals(blocker="TRUST_CONCERN", intent="objection"), regime="hard", registry=other)
        self.assertNotEqual(a.assessment_id, b.assessment_id)
        self.assertEqual(a.relevant_principles, tuple(k for k in b.relevant_principles if k.endswith("@1")))


class ClassifierTests(unittest.TestCase):
    def test_each_specific_blocker(self):
        cases = {"TRUST_CONCERN": (Resistance.TRUST_CONCERN, Strategy.BUILD_TRUST), "PAYMENT_AMOUNT_HESITATION": (Resistance.PRICE_UNCERTAINTY, Strategy.REDUCE_UNCERTAINTY),
                 "PAYMENT_METHOD_UNCERTAINTY": (Resistance.PAYMENT_METHOD_UNCERTAINTY, Strategy.CLARIFY), "TECHNICAL_ISSUE": (Resistance.TECHNICAL_ISSUE, Strategy.CLARIFY),
                 "DEFERRAL": (Resistance.DEFERRAL, Strategy.SLOW_DOWN)}
        for blocker, (res, strat) in cases.items():
            a = HARD(blocker=blocker, stage="OBJECTION", sentiment=0.4, intent="question")
            self.assertEqual((a.resistance_type, a.recommended_strategy), (res, strat), blocker)
            self.assertIn(a.uncertainty, (Uncertainty.POSSIBLE, Uncertainty.LIKELY))
            self.assertTrue(a.detected_mechanisms and a.relevant_principles and a.evidence_level)

    def test_confidence_is_capped_hedged_and_not_a_probability(self):
        a = HARD(blocker="TRUST_CONCERN", trigger="fraud", intent="objection", stage="OBJECTION", sentiment=0.3, trust_signal=0.1)
        self.assertLessEqual(a.confidence, 0.8)
        self.assertIn(a.uncertainty, (Uncertainty.POSSIBLE, Uncertainty.LIKELY))
        self.assertTrue(all(w in a.why[0] for w in ("likely",)) or "possible" in a.why[0])

    def test_generic_objection_cues_corroborate_instead_of_conflicting(self):
        a = HARD(blocker="TRUST_CONCERN", intent="objection", stage="OBJECTION")
        self.assertEqual(a.resistance_type, Resistance.TRUST_CONCERN)

    def test_insufficient_data(self):
        for kw in ({}, dict(sentiment=0.5), dict(stage="START", sentiment=0.5), dict(stage="UNKNOWN", intent="unknown")):
            a = HARD(**kw)
            self.assertEqual((a.psychological_state, a.resistance_type, a.uncertainty, a.confidence), (State.INSUFFICIENT_DATA, Resistance.UNKNOWN, Uncertainty.INSUFFICIENT_DATA, None), kw)
            self.assertEqual((a.detected_mechanisms, a.relevant_principles, a.evidence_level), ((), (), None))
            self.assertIn(SafetyFlag.LOW_CONFIDENCE, a.safety_flags)

    def test_conflicting_signals_do_not_pick_a_mechanism(self):
        for kw in (dict(blocker="PAYMENT_AMOUNT_HESITATION", trigger="fraud", intent="question"),                 # two different causes
                   dict(blocker="TRUST_CONCERN", trust_signal=0.9, sentiment=0.5),                                  # trust signal says the opposite
                   dict(blocker="TRUST_CONCERN", contradiction=True, sentiment=0.5)):
            a = HARD(**kw)
            self.assertEqual((a.psychological_state, a.resistance_type, a.uncertainty), (State.UNKNOWN, Resistance.CONFLICTING, Uncertainty.CONFLICTING_SIGNALS), kw)
            self.assertEqual((a.detected_mechanisms, a.relevant_principles), ((), ()))
            self.assertEqual(a.recommended_strategy, Strategy.ASK_DIAGNOSTIC_QUESTION)
            self.assertLess(a.confidence, 0.6)
            self.assertIn(SafetyFlag.CONFLICTING_SIGNALS, a.safety_flags)

    def test_regime_and_region_are_not_inputs(self):
        self.assertNotIn("region", {f.name for f in dataclasses.fields(Signals)})
        self.assertNotIn("regime", {f.name for f in dataclasses.fields(Signals)})
        snap = {"stage": "objection", "intent": "objection", "sentiment": 0.3, "region": "MX", "snapshot_version": "x"}
        s1 = shadow.signals_from_decision(SimpleNamespace(client_state_snapshot=snap, trigger=None, objection_signal=None))
        s2 = shadow.signals_from_decision(SimpleNamespace(client_state_snapshot={**snap, "region": "ES"}, trigger=None, objection_signal=None))
        self.assertEqual(s1, s2)
        self.assertEqual(s1.stage, "OBJECTION")
        tree = ast.parse((ROOT / "ares_psychology" / "classifier.py").read_text())
        names = {n.id for n in ast.walk(tree) if isinstance(n, ast.Name)} | {n.attr for n in ast.walk(tree) if isinstance(n, ast.Attribute)} \
            | {n.value for n in ast.walk(tree) if isinstance(n, ast.Constant) and isinstance(n.value, str) and n is not tree.body[0].value}
        self.assertFalse({"region", "regime"} & {x.lower() for x in names})                      # code never touches either

    def test_unmapped_production_stage_stays_unknown(self):
        s = shadow.signals_from_decision(SimpleNamespace(client_state_snapshot={"stage": "visited"}, trigger=None, objection_signal=None))
        self.assertIsNone(s.stage)                                                              # ambiguous stage: never guessed
        self.assertEqual(shadow.signals_from_decision(SimpleNamespace()), Signals())


class StrategyTests(unittest.TestCase):
    def test_every_resistance_has_a_plan_and_plans_are_labels(self):
        self.assertEqual(set(PLAN), set(Resistance) - {Resistance.NONE_DETECTED})
        for r, (state, mechs, rec, alt) in PLAN.items():
            self.assertIsInstance(rec, Strategy)
            self.assertTrue(alt is None or isinstance(alt, Strategy))
            if state in (State.UNKNOWN, State.INSUFFICIENT_DATA):
                self.assertEqual(mechs, (), r)

    def test_repair_trust_needs_evidence_of_a_breach_so_v1_never_selects_it(self):
        self.assertNotIn(Strategy.REPAIR_TRUST, {p[2] for p in PLAN.values()} | {p[3] for p in PLAN.values()})

    def test_strategy_is_separate_from_text(self):
        src = "".join((ROOT / "ares_psychology" / f).read_text() for f in ("strategy.py", "engine.py", "classifier.py", "safety.py"))
        for w in ("generate_ai_reply", "send_humanized", "event.reply", "prompt", "openai", "anthropic"):
            self.assertNotIn(w, src)


class SafetyTests(unittest.TestCase):
    def test_avoid_list_is_always_complete(self):
        for kw in ({}, dict(blocker="TRUST_CONCERN", intent="objection"), dict(blocker="DEFERRAL", risk_minor=True)):
            self.assertEqual(set(HARD(**kw).avoid_strategies), set(Avoid))
        for must in ("false_urgency", "fabricated_scarcity", "fabricated_social_proof", "false_claims", "exploiting_sensitive_traits"):
            self.assertIn(must, {a.value for a in Avoid})

    def test_vulnerability_suppresses_persuasion(self):
        for flag in ("risk_minor", "risk_self_exclusion", "financial_distress"):
            a = HARD(**{flag: True}, blocker="TRUST_CONCERN", intent="objection", stage="OBJECTION", sentiment=0.3)
            self.assertEqual((a.recommended_strategy, a.alternative_strategy, a.detected_mechanisms, a.relevant_principles),
                             (Strategy.SLOW_DOWN, Strategy.CONTINUE_NORMAL_FLOW, (), ()), flag)
            self.assertTrue({SafetyFlag.VULNERABLE_PERSON_SIGNAL, SafetyFlag.PERSUASION_SUPPRESSED} <= set(a.safety_flags))
        self.assertNotIn(SafetyFlag.VULNERABLE_PERSON_SIGNAL, HARD(risk_minor=False, blocker="TRUST_CONCERN", intent="objection").safety_flags)

    def test_reactance_risk_adds_slow_down_as_alternative(self):
        a = HARD(blocker="PAYMENT_AMOUNT_HESITATION", sentiment=0.3, momentum="FALLING", stage="PAYMENT")
        self.assertIn(SafetyFlag.REACTANCE_RISK, a.safety_flags)
        self.assertEqual(a.alternative_strategy, Strategy.SLOW_DOWN)

    def test_wording_must_be_hedged(self):
        for bad in ("the client is afraid of X", "definitely a trust issue", "он точно боится", "client always hesitates"):
            with self.assertRaises(ContractError):
                safety.check_wording([bad])
        safety.check_wording(["likely trust_deficit based on cues ['blocker_trust_concern']", "possible price_uncertainty", "insufficient_data"])
        for kw in ({}, dict(blocker="TRUST_CONCERN", trigger="fraud", intent="objection")):
            safety.check_wording(HARD(**kw).why)

    def test_check_assessment_rejects_broken_invariants(self):
        a = HARD(blocker="TRUST_CONCERN", intent="objection")
        safety.check_assessment(a)
        for change in (dict(avoid_strategies=(Avoid.FALSE_URGENCY,)), dict(why=("definitely afraid",)), dict(confidence=0.95)):
            with self.assertRaises(ContractError):
                safety.check_assessment(dataclasses.replace(a, **change))
        unk = HARD(sentiment=0.5)
        with self.assertRaises(ContractError):
            safety.check_assessment(dataclasses.replace(unk, detected_mechanisms=("uncertainty_reduction",)))
        with self.assertRaises(ContractError):
            safety.check_assessment(dataclasses.replace(unk, recommended_strategy=Strategy.BUILD_TRUST))

    def test_prohibited_tactics_are_not_strategies(self):
        for s in Strategy:
            self.assertFalse(any(w in s.value.lower() for w in safety.PROHIBITED_STRATEGY_WORDS), s)
        for c in REG.REGISTRY.all():
            if c.domain is Domain.MANIPULATION:
                self.assertEqual(c.candidate_strategies, ())


class ModeTests(unittest.TestCase):
    def modes(self):
        tree = ast.parse(MAIN_SRC)
        return {n.targets[0].id: n.value.value for n in tree.body if isinstance(n, ast.Assign) and isinstance(n.targets[0], ast.Name)
                and n.targets[0].id.startswith("MODE_") and isinstance(n.value, ast.Constant)}

    def test_existing_modes_unchanged_and_only_hard_is_active(self):
        modes = self.modes()
        self.assertEqual(modes, {"MODE_CASUAL": "casual", "MODE_HARD": "hard", "MODE_ANALYST": "analyst", "MODE_RETENTION": "retention", "MODE_AGENT": "agent"})
        self.assertEqual(engine.ACTIVE_REGIME, modes["MODE_HARD"])                              # HARD is the existing production regime value
        sig = Signals(blocker="TRUST_CONCERN", intent="objection", stage="OBJECTION")
        for name, value in modes.items():
            res = engine.assess(sig, regime=value)
            if name == "MODE_HARD":
                self.assertIsNotNone(res)
            else:
                self.assertIsNone(res, name)                                                      # casual / analyst / retention / agent never reach psychology
        for v in (None, "", "unknown", "hard-ish", 5, "UNKNOWN"):
            self.assertIsNone(engine.assess(sig, regime=v), repr(v))
        self.assertIsNotNone(engine.assess(sig, regime=" Hard "))

    def test_no_new_mode_was_added(self):
        self.assertNotIn("psychology", {v for v in self.modes().values()})
        self.assertNotIn("MODE_PSYCHOLOGY", MAIN_SRC)


class DeterminismAndIsolationTests(unittest.TestCase):
    def test_deterministic(self):
        sig = Signals(blocker="PAYMENT_AMOUNT_HESITATION", intent="question", stage="PAYMENT", sentiment=0.7)
        outs = {json.dumps(engine.assess(sig, regime="hard").to_dict(), sort_keys=True) for _ in range(25)}
        self.assertEqual(len(outs), 1)

    def imports(self):
        out = set()
        for p in (ROOT / "ares_psychology").glob("*.py"):
            for n in ast.walk(ast.parse(p.read_text())):
                if isinstance(n, ast.Import):
                    out |= {a.name for a in n.names}
                elif isinstance(n, ast.ImportFrom):
                    out.add(n.module or "")
        return out

    def test_no_network_llm_randomness_or_production_dependencies(self):
        for m in self.imports():
            self.assertNotIn(m.split(".")[0], {"random", "secrets", "uuid", "requests", "httpx", "aiohttp", "socket", "urllib", "openai", "anthropic", "telethon", "main",
                                               "ares_uplift", "ares_shadow", "ares_osint", "ares_leads", "ares_attribution", "ares_decisions", "language_layer", "scout"}, m)
        engine_imports = set()
        for f in ("classifier.py", "strategy.py", "engine.py", "safety.py", "contracts.py", "knowledge.py", "registry.py"):
            for n in ast.walk(ast.parse((ROOT / "ares_psychology" / f).read_text())):
                if isinstance(n, (ast.Import, ast.ImportFrom)):
                    engine_imports.add(getattr(n, "module", None) or "")
        self.assertFalse({m for m in engine_imports if m.split(".")[0] in {"sqlalchemy", "fastapi", "asyncio", "os", "time", "datetime"}})   # the core is pure (no I/O, no clock)

    def test_only_the_recorder_hook_and_router_mount_reference_the_package(self):
        hits = []
        for p in ROOT.rglob("*.py"):
            parts = p.relative_to(ROOT).parts
            if parts[0] in ("tests", "_archive_old_backups", "_trash", "ares_backups", "backups", "session", "ares_psychology") or parts[0].startswith("backup_") or p.name == "main.py":
                continue
            if "ares_psychology" in p.read_text(encoding="utf-8", errors="ignore"):
                hits.append(str(p.relative_to(ROOT)))
        self.assertEqual(hits, ["ares_decisions/recorder.py"])
        self.assertEqual(MAIN_SRC.count("ares_psychology"), 1)                                  # the read-only router import; no engine call in main.py
        for w in ("assess(", "schedule_assessment", "PsychologicalAssessment", "recommended_strategy"):
            self.assertNotIn(w, MAIN_SRC)

    def test_hook_discards_result_and_cannot_change_a_reply(self):
        src = (ROOT / "ares_decisions" / "recorder.py").read_text()
        self.assertEqual(src.count("_psychology_shadow(decision, session_factory)"), 1)
        fn = next(n for n in ast.walk(ast.parse(src)) if isinstance(n, ast.FunctionDef) and n.name == "record_production_decision")
        self.assertEqual([n for n in ast.walk(fn) if isinstance(n, ast.Assign) and "_psychology_shadow" in ast.dump(n)], [])
        self.assertLess(src.index("_uplift_shadow(decision, session_factory)"), src.index("_psychology_shadow(decision, session_factory)"))
        self.assertLess(src.index("_psychology_shadow(decision, session_factory)"), src.index("return decision.decision_id", src.index("_psychology_shadow(decision")))


class ShadowTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.engine = create_async_engine("sqlite+aiosqlite://", poolclass=StaticPool)
        await dec_migrate.ensure_schema(self.engine)
        await migrate.ensure_schema(self.engine)
        self.sf = async_sessionmaker(self.engine, expire_on_commit=False)
        recorder._seen.clear()
        recorder._state.update(fails=0, paused_until=0.0)
        shadow._state.update(fails=0, paused_until=0.0)
        self.env = mock.patch.dict(os.environ, {"ARES_DECISION_LEDGER_ENABLED": "true", "ARES_PSYCHOLOGY_SHADOW_ENABLED": "true"})
        self.env.start()
        for k in ("ARES_UPLIFT_SHADOW_ENABLED", "ARES_UPLIFT_ENABLED", "ARES_DECISION_EVIDENCE_ENABLED"):
            os.environ.pop(k, None)

    async def asyncTearDown(self):
        for t in list(shadow._tasks):
            t.cancel()
        self.env.stop()
        await self.engine.dispose()

    async def drain(self):
        while recorder._tasks or shadow._tasks:
            await asyncio.gather(*list(recorder._tasks), *list(shadow._tasks), return_exceptions=True)

    def record(self, regime, msg=1, chat=5, **kw):
        return recorder.record_production_decision(session_factory=self.sf, chat_id=chat, message_id=msg, regime=regime, trigger=kw.get("trigger"),
                                                   objection_signal=kw.get("objection_signal"),
                                                   client_state=kw.get("cs", {"stage": "objection", "conversation": {"intent": "objection", "sentiment": 0.3, "messages_count": 4}}))

    async def n(self, table="psychology_assessments"):
        async with self.sf() as s:
            return (await s.execute(text(f"select count(*) from {table}"))).scalar()

    async def test_only_hard_decisions_are_assessed(self):
        for i, regime in enumerate(("casual", "analyst", "retention", "agent", None, "hard"), start=1):
            self.record(regime, msg=i)
        await self.drain()
        self.assertEqual(await self.n(), 1)
        async with self.sf() as s:
            row = (await s.execute(text("select payload from psychology_assessments"))).scalar()
        p = json.loads(row) if isinstance(row, str) else row
        self.assertEqual((p["knowledge_version"], p["resistance_type"], p["recommended_strategy"]), ("psychology.v1", "unspecified", "ASK_DIAGNOSTIC_QUESTION"))

    async def test_branch_decisions_are_never_assessed(self):
        from ares_decisions.branches import record_branch_decision
        record_branch_decision("followup", session_factory=self.sf, chat_id=5)
        record_branch_decision("fixed_trigger", session_factory=self.sf, chat_id=5, trigger="fraud")
        await self.drain()
        self.assertEqual(await self.n(), 0)

    async def test_flag_default_off(self):
        with mock.patch.dict(os.environ, {"ARES_PSYCHOLOGY_SHADOW_ENABLED": ""}):
            self.record("hard")
            await self.drain()
        os.environ.pop("ARES_PSYCHOLOGY_SHADOW_ENABLED")
        self.record("hard", msg=2)
        await self.drain()
        self.assertEqual(await self.n(), 0)
        self.assertFalse(shadow.shadow_enabled())

    async def test_ledger_decision_is_identical_with_flag_on_or_off(self):
        self.record("hard", msg=1)
        await self.drain()
        with mock.patch.dict(os.environ, {"ARES_PSYCHOLOGY_SHADOW_ENABLED": "false"}):
            self.record("hard", msg=2)
            await self.drain()
        async with self.sf() as s:
            rows = {r["message_id"]: dict(r) for r in (await s.execute(select(dec_store.production_decisions))).mappings().all()}
        strip = lambda r: {k: v for k, v in r.items() if k not in ("id", "decision_id", "message_id", "created_at")}
        self.assertEqual(strip(rows[1]), strip(rows[2]))
        self.assertEqual(await self.n(), 1)

    async def test_failures_are_fail_open_for_production(self):
        with mock.patch.object(PsychologyRepository, "save", side_effect=RuntimeError("db down")), self.assertLogs("ares_psychology", level="ERROR"):
            did = self.record("hard")
            await self.drain()
        self.assertTrue(did.startswith("pd_"))
        self.assertEqual(await self.n("production_decisions"), 1)
        self.assertEqual(shadow._state["fails"], 1)
        with mock.patch.object(shadow, "assess", side_effect=RuntimeError("engine bug")), self.assertLogs("ares_psychology", level="ERROR"):
            self.record("hard", msg=2)
            await self.drain()
        self.assertEqual(await self.n("production_decisions"), 2)
        with mock.patch.object(recorder, "_psychology_shadow", side_effect=RuntimeError("hook bug")):
            self.assertIsNone(self.record("hard", msg=3)) if False else None
            self.record("hard", msg=3)                                                         # never raises into the caller
        for bad in (None, object(), SimpleNamespace(), 5):
            self.assertIsInstance(shadow.schedule_assessment(bad, self.sf), bool)

    async def test_breaker_and_backlog_drop_shadow_work_only(self):
        shadow._state["paused_until"] = time.monotonic() + 60
        did = self.record("hard")
        await self.drain()
        self.assertTrue(did.startswith("pd_"))
        self.assertEqual(await self.n(), 0)

    async def test_does_not_delay_the_caller(self):
        async def slow(self_, *a, **k):
            await asyncio.sleep(3)
            return True
        with mock.patch.object(PsychologyRepository, "save", slow):
            t0 = time.perf_counter()
            self.record("hard")
            self.assertLess(time.perf_counter() - t0, 0.05)
            for t in list(shadow._tasks):
                t.cancel()

    async def test_missing_table_is_fail_open(self):
        async with self.engine.begin() as c:
            await c.execute(text("drop table psychology_assessments"))
        with self.assertLogs("ares_psychology", level="ERROR"):
            did = self.record("hard")
            await self.drain()
        self.assertTrue(did.startswith("pd_"))

    async def test_repository_idempotent_and_conflict(self):
        a = HARD(blocker="TRUST_CONCERN", intent="objection")
        repo = PsychologyRepository(self.sf)
        self.assertTrue(await repo.save("pd_1", 5, T0, a))
        self.assertFalse(await repo.save("pd_1", 5, T0, a))
        with self.assertRaises(PsychologyConflict):
            await repo.save("pd_1", 5, T0, HARD(blocker="DEFERRAL", sentiment=0.4, stage="START"))
        self.assertEqual((await repo.latest_for_chat(5))["assessment"], a)
        self.assertIsNone(await repo.latest_for_chat(6))
        self.assertEqual(await self.n(), 1)


class MigrationTests(unittest.IsolatedAsyncioTestCase):
    async def test_plan_apply_rollback(self):
        eng = create_async_engine("sqlite+aiosqlite://", poolclass=StaticPool)
        plan = migrate.plan(eng.dialect)
        self.assertTrue(plan[0].startswith("CREATE TABLE IF NOT EXISTS psychology_assessments"))
        from sqlalchemy.dialects import postgresql
        self.assertTrue(any("BEFORE UPDATE OR DELETE" in s for s in migrate.plan(postgresql.dialect())))
        self.assertEqual(migrate.rollback_plan(postgresql.dialect())[-1], "DROP TABLE IF EXISTS psychology_assessments")
        async with eng.connect() as c:
            self.assertEqual((await c.execute(text("select count(*) from sqlite_master where name='psychology_assessments'"))).scalar(), 0)
        await migrate.ensure_schema(eng)
        await migrate.ensure_schema(eng)
        await migrate.rollback_schema(eng)
        async with eng.connect() as c:
            self.assertEqual((await c.execute(text("select count(*) from sqlite_master where name='psychology_assessments'"))).scalar(), 0)
        await eng.dispose()

    def test_never_applied_implicitly(self):
        for f in ("shadow.py", "repository.py", "api.py", "engine.py"):
            self.assertNotIn("ensure_schema", (ROOT / "ares_psychology" / f).read_text())


class ApiTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.engine = create_async_engine("sqlite+aiosqlite://", poolclass=StaticPool)
        await dec_migrate.ensure_schema(self.engine)
        await migrate.ensure_schema(self.engine)
        self.sf = async_sessionmaker(self.engine, expire_on_commit=False)
        app = FastAPI()

        async def require_admin(x_admin_token: str | None = Header(default=None)):
            if x_admin_token != "ok":
                raise HTTPException(401, "Missing token")
        app.include_router(papi.build_router(require_admin, self.sf, None))
        self.c = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t")

    async def asyncTearDown(self):
        await self.c.aclose()
        await self.engine.dispose()

    async def test_guard_empty_and_available(self):
        self.assertEqual((await self.c.get("/api/psychology/5")).status_code, 401)
        self.assertEqual((await self.c.get("/api/psychology/5", headers={"X-Admin-Token": "bad"})).status_code, 401)
        H = {"X-Admin-Token": "ok"}
        d = (await self.c.get("/api/psychology/5", headers=H)).json()
        self.assertEqual((d["mode"], d["status"], d["assessment"], d["knowledge_version"], d["phase"]), ("not active", "none", None, "psychology.v1", "shadow_only"))
        self.assertEqual((await self.c.get("/api/psychology/0", headers=H)).status_code, 400)
        self.assertEqual((await self.c.get("/api/psychology/abc", headers=H)).status_code, 422)
        async with self.sf() as s:
            await s.execute(insert(dec_store.production_decisions).values(decision_id="pd_1", chat_id=5, message_id=1, created_at=T0, decision_path="llm_reply", regime="hard",
                                                                          **{c.name: {} if "JSON" in str(c.type) else "x" for c in dec_store.production_decisions.columns
                                                                             if not c.nullable and not c.primary_key and c.name not in ("decision_id", "chat_id", "message_id", "created_at", "decision_path", "regime")}))
            await s.commit()
        a = HARD(blocker="TRUST_CONCERN", intent="objection", stage="OBJECTION")
        await PsychologyRepository(self.sf).save("pd_1", 5, T0, a)
        d = (await self.c.get("/api/psychology/5", headers=H)).json()
        self.assertEqual((d["mode"], d["status"], d["assessment"]["recommended_strategy"], d["decision_id"]), ("HARD", "available", "BUILD_TRUST", "pd_1"))
        b = HARD(sentiment=0.5)
        await PsychologyRepository(self.sf).save("pd_2", 6, T0, b)
        self.assertEqual((await self.c.get("/api/psychology/6", headers=H)).json()["status"], "insufficient")

    async def test_storage_not_migrated_and_no_write_routes(self):
        async with self.engine.begin() as c:
            await c.execute(text("drop table psychology_assessments"))
        d = (await self.c.get("/api/psychology/5", headers={"X-Admin-Token": "ok"})).json()
        self.assertEqual((d["storage"], d["status"]), ("not_migrated", "none"))
        for method in ("post", "put", "delete", "patch"):
            self.assertEqual((await getattr(self.c, method)("/api/psychology/5", headers={"X-Admin-Token": "ok"})).status_code, 405)
        self.assertEqual((ROOT / "ares_psychology" / "api.py").read_text().count("@router."), 1)


class PanelTests(unittest.TestCase):
    def test_panel_block_is_read_only_and_inside_the_lead_drawer(self):
        s = (ROOT / "templates" / "panel.html").read_text(encoding="utf-8")
        fn = s[s.index("async function ljPsych"):s.index("function closeLead")]
        self.assertIn("'GET', '/api/psychology/'", fn)
        for w in ("'POST'", "'PUT'", "'DELETE'", "<button", "el('button'"):
            self.assertNotIn(w, fn)
        self.assertEqual(s.count("view-psychology"), 0)                                         # no separate tab
        for k in ("ps.title", "ps.mode", "ps.strategy", "ps.why", "ps.avoid", "ps.evidence"):
            self.assertEqual(s.count(f'"{k}":'), 2, k)                                           # both languages


if __name__ == "__main__":
    unittest.main()
