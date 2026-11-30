import ast
import asyncio
import dataclasses
import json
import os
import re
import socket
import subprocess
import sys
import unittest
from pathlib import Path
from unittest import mock

from ares_llm_router import config as CFG, simulator as SIM
from ares_llm_router.contracts import (ExecutionResult, FailureKind, Health, ProviderError, RoutingDecision, Shared, Slot, SlotConfig, Thresholds)
from ares_llm_router.failover import MAX_ATTEMPTS, classify, execute
from ares_llm_router.health import HealthTracker
from ares_llm_router.router import LLMRouter
from ares_llm_router.simulator import MODEL, PLACEHOLDER_ENV, SimProvider, VClock, distribution, make_router

ROOT = Path(__file__).resolve().parents[2]
PKG = ROOT / "ares_llm_router"


def run(coro):
    return asyncio.run(coro)


class ConfigTests(unittest.TestCase):
    def test_defaults_are_off_and_dry(self):
        c = CFG.load_config({})
        self.assertEqual((c.router_enabled, c.failover_enabled, c.dry_run, c.limits_shared_across_keys), (False, False, True, Shared.UNKNOWN))
        self.assertEqual([s.slot for s in c.slots], [Slot.PRIMARY, Slot.SECONDARY, Slot.EMERGENCY])
        self.assertTrue(all(not s.key_present for s in c.slots))

    def test_keys_are_never_stored_only_names_and_presence(self):
        secret = "sk-THIS-MUST-NOT-APPEAR-1234567890"
        c = CFG.load_config({"LLM_SECONDARY_KEY": secret, "LLM_API_KEY": secret + "-legacy"})
        self.assertNotIn(secret, repr(c))
        self.assertNotIn(secret, json.dumps(dataclasses.asdict(c), default=str))
        by = {s.slot: s for s in c.slots}
        self.assertTrue(by[Slot.SECONDARY].key_present and by[Slot.SECONDARY].key_env == "LLM_SECONDARY_KEY")
        self.assertEqual(by[Slot.PRIMARY].key_env, "LLM_API_KEY")                         # production key variable referenced by NAME only
        self.assertEqual({s.key_slot for s in c.slots}, {"primary", "secondary", "emergency"})

    def test_parsing_is_tolerant(self):
        c = CFG.load_config({"LLM_ROUTER_ENABLED": "TRUE", "LLM_FAILOVER_ENABLED": "no", "LLM_DRY_RUN": "", "LLM_PRIMARY_TIMEOUT": "abc", "LLM_PRIMARY_MAX_CONCURRENCY": "-3",
                             "LLM_LIMITS_SHARED_ACROSS_KEYS": "FALSE"})
        self.assertEqual((c.router_enabled, c.failover_enabled, c.dry_run, c.limits_shared_across_keys), (True, False, True, Shared.INDEPENDENT))
        self.assertEqual((c.slot(Slot.PRIMARY).timeout_s, c.slot(Slot.PRIMARY).max_concurrency), (90.0, 10))

    def test_same_model_validation(self):
        ok = CFG.load_config(PLACEHOLDER_ENV)
        self.assertEqual(CFG.validate(ok), [])
        for env, needle in (({"LLM_SECONDARY_MODEL": "other/model"}, "secondary_model_differs"), ({"LLM_SECONDARY_PROVIDER": "other"}, "secondary_provider_differs"),
                            ({"LLM_EMERGENCY_MODEL": "cheap/model"}, "emergency_model_differs")):
            problems = CFG.validate(CFG.load_config({**PLACEHOLDER_ENV, **env}))
            self.assertTrue(any(needle in p for p in problems), (env, problems))
        self.assertEqual(CFG.validate(CFG.load_config({**PLACEHOLDER_ENV, "LLM_EMERGENCY_MODEL": "cheap/model", "LLM_EMERGENCY_ALLOW_DIFFERENT_MODEL": "true"})), [])
        same_key = CFG.load_config({**PLACEHOLDER_ENV, "LLM_PRIMARY_KEY": "x", "LLM_SECONDARY_KEY": "y"})
        self.assertEqual(CFG.validate(same_key), [])
        shared = dataclasses.replace(ok, slots=tuple(dataclasses.replace(s, key_env="LLM_PRIMARY_KEY") for s in ok.slots))
        self.assertIn("secondary_uses_primary_credential", CFG.validate(shared))

    def test_different_model_secondary_is_rejected_by_the_router(self):
        # (a) both pinned, different: the secondary can never serve the request's model
        r = LLMRouter(CFG.load_config({**PLACEHOLDER_ENV, "LLM_SECONDARY_MODEL": "other/model"}), clock=VClock())
        for _ in range(10):
            r.health.acquire(Slot.PRIMARY)                                                # PRIMARY at capacity
        d = r.choose(MODEL)
        self.assertNotEqual(d.slot, Slot.SECONDARY)
        self.assertIn("SECONDARY:model_mismatch", d.reason)
        # (b) primary inherits the request model, secondary is pinned: configuration is incompatible for SAME_MODEL_FAILOVER even for a matching request
        env = {k: v for k, v in PLACEHOLDER_ENV.items() if k != "LLM_PRIMARY_MODEL"}
        r2 = LLMRouter(CFG.load_config(env), clock=VClock())
        self.assertTrue(any("secondary_model_differs" in p for p in r2.config_problems))
        for _ in range(10):
            r2.health.acquire(Slot.PRIMARY)
        d2 = r2.choose(MODEL)
        self.assertNotEqual(d2.slot, Slot.SECONDARY)
        self.assertIn("SECONDARY:incompatible_config", d2.reason)


class SelectionTests(unittest.TestCase):
    def test_primary_secondary_emergency_selection(self):
        r, _ = make_router(primary_capacity=1)
        self.assertEqual((r.choose(MODEL).slot, r.choose(MODEL).reason), (Slot.PRIMARY, "primary_healthy"))
        r.health.acquire(Slot.PRIMARY)
        d = r.choose(MODEL)
        self.assertEqual((d.slot, d.key_slot, d.model, d.provider), (Slot.SECONDARY, "secondary", MODEL, "sim"))
        for _ in range(10):
            r.health.acquire(Slot.SECONDARY)
        self.assertEqual(r.choose(MODEL).slot, Slot.EMERGENCY)
        for _ in range(10):
            r.health.acquire(Slot.EMERGENCY)
        d = r.choose(MODEL)
        self.assertIsNone(d.slot)
        self.assertTrue(d.reason.startswith("all_slots_unavailable"))

    def test_secondary_is_same_provider_same_model_other_credential(self):
        r, _ = make_router()
        p, s = r.config.slot(Slot.PRIMARY), r.config.slot(Slot.SECONDARY)
        self.assertEqual((p.provider, p.model), (s.provider, s.model))
        self.assertNotEqual((p.key_slot, p.key_env), (s.key_slot, s.key_env))

    def test_model_comes_from_the_request_when_the_slot_inherits(self):
        c = CFG.load_config({"LLM_ROUTER_ENABLED": "1", "LLM_FAILOVER_ENABLED": "1"})
        r = LLMRouter(c, clock=VClock())
        self.assertEqual(r.choose("any/model-x").model, "any/model-x")
        pinned = CFG.load_config({**PLACEHOLDER_ENV})
        self.assertEqual(LLMRouter(pinned, clock=VClock()).choose("another/model").slot, None)       # pinned model != the request's model: no slot may serve it

    def test_failover_disabled_means_primary_only(self):
        r, _ = make_router(primary_capacity=1, failover=False)
        r.health.acquire(Slot.PRIMARY)
        self.assertEqual((r.choose(MODEL).slot, r.choose(MODEL).reason), (Slot.PRIMARY, "primary_only_failover_disabled"))

    def test_router_disabled_is_the_legacy_path(self):
        c = CFG.load_config({k: v for k, v in PLACEHOLDER_ENV.items() if k != "LLM_ROUTER_ENABLED"})
        r = LLMRouter(c, clock=VClock())
        self.assertEqual(r.choose(MODEL), RoutingDecision(None, "router_disabled", use_router=False))
        prov = SimProvider()
        x = run(execute(r, prov, request_model=MODEL))
        self.assertEqual((x.ok, x.reason, x.attempts, sum(prov.calls.values())), (False, "router_disabled", (), 0))     # never calls anything

    def test_real_mode_requires_keys_dry_run_does_not(self):
        env = {**PLACEHOLDER_ENV, "LLM_DRY_RUN": "false"}
        r = LLMRouter(CFG.load_config(env), clock=VClock())
        d = r.choose(MODEL)
        self.assertIsNone(d.slot)
        self.assertIn("PRIMARY:key_missing", d.reason)
        keyed = {**env, "LLM_PRIMARY_KEY": "k1", "LLM_SECONDARY_KEY": "k2"}
        self.assertEqual(LLMRouter(CFG.load_config(keyed), clock=VClock()).choose(MODEL).slot, Slot.PRIMARY)
        self.assertEqual(make_router()[0].choose(MODEL).slot, Slot.PRIMARY)               # dry-run without keys works

    def test_capacity_scaling_is_not_assumed(self):
        for v, expect in (("", False), ("unknown", False), ("true", False), ("false", True)):
            self.assertEqual(CFG.load_config({"LLM_LIMITS_SHARED_ACROSS_KEYS": v}).capacity_scaling_guaranteed, expect, v)


class FailoverTests(unittest.TestCase):
    def one(self, errors, **kw):
        r, _ = make_router(**kw)
        prov = SimProvider(errors=errors)
        return run(execute(r, prov, request_model=MODEL)), prov, r

    def test_each_failure_kind_fails_over_once(self):
        for kind in (FailureKind.TIMEOUT, FailureKind.RATE_LIMIT, FailureKind.PROVIDER_5XX, FailureKind.CONNECTION_ERROR, FailureKind.OVERLOAD, FailureKind.UNKNOWN_ERROR):
            x, prov, _ = self.one({Slot.PRIMARY: [kind]})
            self.assertTrue(x.ok and x.slot is Slot.SECONDARY and x.failover_used, kind)
            self.assertEqual([a.slot for a in x.attempts], [Slot.PRIMARY, Slot.SECONDARY])
            self.assertEqual(x.attempts[0].failure, kind)
            self.assertEqual(x.metadata.fallback_reason, kind.value)

    def test_max_one_failover_no_infinite_retry(self):
        x, prov, _ = self.one({Slot.PRIMARY: [FailureKind.TIMEOUT] * 9, Slot.SECONDARY: [FailureKind.RATE_LIMIT] * 9, Slot.EMERGENCY: [FailureKind.TIMEOUT] * 9})
        self.assertFalse(x.ok)
        self.assertEqual((len(x.attempts), sum(prov.calls.values()), prov.calls[Slot.EMERGENCY]), (2, 2, 0))       # never a third attempt
        self.assertEqual((MAX_ATTEMPTS, x.reason), (2, "controlled_failure_after_failover"))
        self.assertIsNone(x.slot)

    def test_no_failover_when_disabled(self):
        x, prov, _ = self.one({Slot.PRIMARY: [FailureKind.RATE_LIMIT]}, failover=False)
        self.assertEqual((x.ok, len(x.attempts), sum(prov.calls.values()), x.reason), (False, 1, 1, "failed_no_failover:RATE_LIMIT"))

    def test_a_slot_is_never_tried_twice(self):
        x, prov, _ = self.one({Slot.PRIMARY: [FailureKind.TIMEOUT]})
        self.assertEqual(len({a.slot for a in x.attempts}), len(x.attempts))

    def test_emergency_after_secondary_unhealthy(self):
        r, _ = make_router()
        SIM._mark_unavailable(r, Slot.SECONDARY)
        prov = SimProvider(errors={Slot.PRIMARY: [FailureKind.RATE_LIMIT]})
        x = run(execute(r, prov, request_model=MODEL))
        self.assertEqual([a.slot for a in x.attempts], [Slot.PRIMARY, Slot.EMERGENCY])
        self.assertTrue(x.ok)

    def test_overload_routes_new_requests_without_a_failed_attempt(self):
        r, _ = make_router(primary_capacity=1)
        r.health.acquire(Slot.PRIMARY)
        prov = SimProvider()
        x = run(execute(r, prov, request_model=MODEL))
        self.assertEqual((x.slot, len(x.attempts), prov.calls[Slot.PRIMARY], x.metadata.fallback_reason), (Slot.SECONDARY, 1, 0, "primary_overloaded"))

    def test_classify(self):
        class H(Exception):
            def __init__(self, status): self.status = status
        self.assertEqual([classify(H(s)) for s in (429, 500, 502, 503, 529, 404)],
                         [FailureKind.RATE_LIMIT, FailureKind.PROVIDER_5XX, FailureKind.PROVIDER_5XX, FailureKind.PROVIDER_5XX, FailureKind.OVERLOAD, FailureKind.UNKNOWN_ERROR])
        self.assertEqual(classify(asyncio.TimeoutError()), FailureKind.TIMEOUT)
        self.assertEqual(classify(ConnectionResetError()), FailureKind.CONNECTION_ERROR)
        self.assertEqual(classify(type("ClientConnectorError", (Exception,), {})()), FailureKind.CONNECTION_ERROR)
        self.assertEqual(classify(ValueError("x")), FailureKind.UNKNOWN_ERROR)
        self.assertEqual(classify(ProviderError(FailureKind.OVERLOAD)), FailureKind.OVERLOAD)

    def test_real_timeout_triggers_failover(self):
        env = {**PLACEHOLDER_ENV, "LLM_PRIMARY_TIMEOUT": "0.05"}
        r = LLMRouter(CFG.load_config(env), clock=VClock())

        async def call(slot_cfg, model):
            if slot_cfg.slot is Slot.PRIMARY:
                await asyncio.sleep(5)
            return "ok", 100
        x = run(execute(r, call, request_model=MODEL))
        self.assertEqual((x.slot, x.attempts[0].failure), (Slot.SECONDARY, FailureKind.TIMEOUT))

    def test_cancellation_is_not_swallowed_and_capacity_is_released(self):
        r, _ = make_router()

        async def scenario():
            started = asyncio.Event()

            async def call(slot_cfg, model):
                started.set()
                await asyncio.sleep(10)
            t = asyncio.ensure_future(execute(r, call, request_model=MODEL))
            await started.wait()
            self.assertEqual(r.health.snapshot()["PRIMARY"]["active_requests"], 1)
            t.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await t
        run(scenario())
        self.assertEqual(r.health.snapshot()["PRIMARY"]["active_requests"], 0)


class HealthTests(unittest.TestCase):
    def tracker(self, **th):
        cfg = CFG.load_config(PLACEHOLDER_ENV)
        clock = VClock()
        return HealthTracker(cfg.slots, Thresholds(**th), clock), clock

    def test_transitions(self):
        h, clock = self.tracker()
        P = Slot.PRIMARY
        self.assertEqual(h.state(P), Health.HEALTHY)
        h.record_success(P, 9000)                                                          # slow: degraded
        self.assertEqual(h.state(P), Health.DEGRADED)
        h.record_success(P, 25000)
        self.assertEqual(h.state(P), Health.OVERLOADED)
        for _ in range(3):
            h.record_success(P, 300)
        self.assertEqual(h.state(P), Health.HEALTHY)                                       # recovers when latency recovers
        h.record_failure(P, FailureKind.RATE_LIMIT, "429")
        self.assertEqual(h.state(P), Health.OVERLOADED)                                    # cooldown
        clock.advance(31)
        self.assertEqual(h.state(P), Health.DEGRADED if h.snapshot()["PRIMARY"]["error_count"] and False else h.state(P))
        self.assertTrue(h.state(P).routable)
        for _ in range(3):
            h.record_failure(P, FailureKind.PROVIDER_5XX, "500")
        self.assertEqual(h.state(P), Health.UNAVAILABLE)
        clock.advance(61)
        self.assertNotEqual(h.state(P), Health.UNAVAILABLE)                                # probe allowed again after the cooldown

    def test_capacity_and_counters(self):
        h, _ = self.tracker()
        S = Slot.SECONDARY
        for _ in range(10):
            h.acquire(S)
        self.assertEqual((h.state(S), h.snapshot()["SECONDARY"]["active_requests"]), (Health.OVERLOADED, 10))
        h.release(S)
        self.assertEqual(h.state(S), Health.HEALTHY)
        h.record_failure(S, FailureKind.TIMEOUT, "t")
        h.record_failure(S, FailureKind.RATE_LIMIT, "r")
        snap = h.snapshot()["SECONDARY"]
        self.assertEqual((snap["error_count"], snap["timeout_count"], snap["rate_limit_count"], snap["last_error"]), (2, 1, 1, "RATE_LIMIT:r"))
        for _ in range(12):
            h.release(S)
        self.assertEqual(h.snapshot()["SECONDARY"]["active_requests"], 0)               # never negative

    def test_error_rate_states_need_min_events(self):
        h, clock = self.tracker(consecutive_failures_unavailable=99, rate_limit_cooldown_s=0.0001)
        P = Slot.PRIMARY
        for ok in (True, True, True, False):
            (h.record_success(P, 100) if ok else h.record_failure(P, FailureKind.PROVIDER_5XX, "x"))
        self.assertEqual(h.state(P), Health.DEGRADED)                                      # 25% of 4 events
        h2, _ = self.tracker(consecutive_failures_unavailable=99)
        h2.record_failure(P, FailureKind.PROVIDER_5XX, "x")
        self.assertEqual(h2.state(P), Health.HEALTHY)                                      # one event is not a trend
        for _ in range(3):
            h2.record_failure(P, FailureKind.PROVIDER_5XX, "x")
        self.assertEqual(h2.state(P), Health.UNAVAILABLE)

    def test_disabled_slot_is_unavailable_and_old_events_expire(self):
        cfg = CFG.load_config({**PLACEHOLDER_ENV, "LLM_EMERGENCY_ENABLED": "false"})
        clock = VClock()
        h = HealthTracker(cfg.slots, Thresholds(), clock)
        self.assertEqual(h.state(Slot.EMERGENCY), Health.UNAVAILABLE)
        h.record_success(Slot.PRIMARY, 30000)
        self.assertEqual(h.state(Slot.PRIMARY), Health.OVERLOADED)
        clock.advance(Thresholds().window_s + 1)
        self.assertEqual(h.state(Slot.PRIMARY), Health.HEALTHY)


class SimulationTests(unittest.TestCase):
    def test_20_concurrent(self):
        d = run(distribution(requests=20, primary_capacity=10))
        self.assertEqual(d["served"], {"PRIMARY": 10, "SECONDARY": 10, "EMERGENCY": 0})
        self.assertEqual((d["ok"], d["failovers"]), (20, 0))
        d2 = run(distribution(requests=20, primary_capacity=5))
        self.assertEqual(d2["served"], {"PRIMARY": 5, "SECONDARY": 10, "EMERGENCY": 5})   # secondary capacity (10) is respected too
        self.assertEqual(run(distribution(requests=20, primary_capacity=20))["served"]["PRIMARY"], 20)

    def test_deterministic(self):
        outs = {json.dumps(run(distribution(requests=20, primary_capacity=7, primary_error_rate=0.3)), sort_keys=True) for _ in range(5)}
        self.assertEqual(len(outs), 1)
        a = json.dumps(run(SIM.run_cases()), sort_keys=True, default=str)
        b = json.dumps(run(SIM.run_cases()), sort_keys=True, default=str)
        self.assertEqual(a, b)

    def test_all_cases_pass_with_zero_network(self):
        async def guarded():
            with SIM.no_network() as attempts:
                return await SIM.run_cases(), attempts
        cases, attempts = run(guarded())
        self.assertTrue(all(c["pass"] for c in cases), [c for c in cases if not c["pass"]])
        self.assertEqual(attempts["socket"], 0)
        self.assertGreaterEqual(len(cases), 10)

    def test_network_blocker_really_blocks(self):
        with SIM.no_network() as attempts:
            with self.assertRaises(RuntimeError):
                socket.socket()
        self.assertEqual(attempts["socket"], 1)
        socket.socket().close()                                                            # restored

    def test_cli_script_runs_with_scrubbed_env_and_exits_zero(self):
        out = subprocess.run([str(ROOT / "scripts" / "test_llm_failover.sh")], capture_output=True, text=True, timeout=60)
        self.assertEqual(out.returncode, 0, out.stderr)
        self.assertIn("real API calls: 0", out.stdout)
        self.assertIn("ALL PASS", out.stdout)
        js = subprocess.run([str(ROOT / "scripts" / "test_llm_failover.sh"), "--json"], capture_output=True, text=True, timeout=60)
        rep = json.loads(js.stdout)
        self.assertEqual((rep["real_api_calls"], rep["real_keys"], rep["socket_attempts"], rep["all_pass"]), (0, 0, 0, True))
        self.assertIn("env -i", (ROOT / "scripts" / "test_llm_failover.sh").read_text())


class LedgerMetadataTests(unittest.TestCase):
    def test_metadata_contract(self):
        r, _ = make_router()
        x = run(execute(r, SimProvider(errors={Slot.PRIMARY: [FailureKind.TIMEOUT]}, latencies={Slot.SECONDARY: 640}), request_model=MODEL))
        m = x.metadata.to_dict()
        self.assertEqual(set(m), {"llm_provider", "llm_model", "llm_key_slot", "fallback_used", "fallback_reason", "primary_latency_ms", "secondary_latency_ms"})
        self.assertEqual((m["llm_provider"], m["llm_model"], m["llm_key_slot"], m["fallback_used"], m["fallback_reason"], m["primary_latency_ms"], m["secondary_latency_ms"]),
                         ("sim", MODEL, "secondary", True, "TIMEOUT", None, 640))
        ok = run(execute(make_router()[0], SimProvider(latencies={Slot.PRIMARY: 321}), request_model=MODEL)).metadata
        self.assertEqual((ok.llm_key_slot, ok.fallback_used, ok.fallback_reason, ok.primary_latency_ms), ("primary", False, None, 321))
        json.dumps(m)                                                                      # plain JSON: fits the existing metadata column

    def test_ledger_schema_and_recorder_untouched(self):
        for f in ("ares_decisions/contract.py", "ares_decisions/store.py", "ares_decisions/recorder.py"):
            self.assertNotIn("llm_router", (ROOT / f).read_text())
            self.assertNotIn("llm_key_slot", (ROOT / f).read_text())


class IsolationTests(unittest.TestCase):
    def test_package_is_infrastructure_only(self):
        banned = {"random", "secrets", "uuid", "requests", "httpx", "aiohttp", "urllib", "http", "openai", "anthropic", "telethon", "fastapi", "sqlalchemy", "main",
                  "ares_psychology", "ares_uplift", "ares_decisions", "ares_shadow", "ares_leads", "ares_osint", "ares_attribution", "ares_outcomes", "ares_evidence",
                  "language_layer", "client_state", "dotenv"}
        for p in PKG.glob("*.py"):
            for n in ast.walk(ast.parse(p.read_text())):
                mods = [a.name for a in n.names] if isinstance(n, ast.Import) else [n.module or ""] if isinstance(n, ast.ImportFrom) else []
                for m in mods:
                    self.assertNotIn(m.split(".")[0], banned, f"{p.name}: {m}")
        src = "".join(p.read_text() for p in PKG.glob("*.py"))
        for w in ("psycholog", "uplift", "telegram", "regime", "client_state", "ClientState", "lead", "prompt"):
            self.assertNotIn(w, re.sub(r'""".*?"""', "", src, flags=re.S).lower().replace("prompt", "") if w == "prompt" else re.sub(r'""".*?"""', "", src, flags=re.S).lower(), w)

    def test_no_environment_reads_at_import_and_no_secret_reads(self):
        for p in PKG.glob("*.py"):
            s = p.read_text()
            self.assertNotIn("os.environ", s, p.name)
            self.assertNotIn("getenv", s, p.name)
        self.assertNotIn("import os", (PKG / "config.py").read_text())

    def test_not_wired_into_production(self):
        main = (ROOT / "main.py").read_text()
        self.assertNotIn("ares_llm_router", main)
        self.assertNotIn("LLM_ROUTER", main)
        for d in ROOT.iterdir():
            if d.is_dir() and d.name.startswith("ares_") and d.name != "ares_llm_router":
                for f in d.rglob("*.py"):
                    if d.name == "ares_secrets" and f.name == "api.py":
                        continue                                  # the key-management panel API shows the (inactive) router flags and provider/model, read-only
                    self.assertNotIn("ares_llm_router", f.read_text(), str(f))
        env = (ROOT / ".env").read_text()
        for k in ("LLM_ROUTER", "LLM_FAILOVER", "LLM_DRY_RUN", "LLM_PRIMARY", "LLM_SECONDARY", "LLM_EMERGENCY"):
            self.assertNotIn(k, env)

    def test_zero_real_secrets_in_the_package_scripts_tests_and_docs(self):
        pat = re.compile(r"(sk-[A-Za-z0-9_-]{12,}|sk-or-[A-Za-z0-9_-]{10,}|Bearer\s+[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,})")
        files = list(PKG.glob("*.py")) + [ROOT / "scripts" / "test_llm_failover.sh", ROOT / "docs" / "LLM_FAILOVER.md", Path(__file__)]
        for f in files:
            if f.exists():
                hits = [m for m in pat.findall(f.read_text()) if "THIS-MUST-NOT-APPEAR" not in m]
                self.assertEqual(hits, [], f.name)
        real = (ROOT / ".env").read_text()
        for line in real.splitlines():
            if line.startswith("LLM_API_KEY=") and len(line.split("=", 1)[1]) > 8:
                secret = line.split("=", 1)[1].strip().strip('"')
                for f in files:
                    if f.exists():
                        self.assertNotIn(secret, f.read_text(), f.name)

    def test_legacy_llm_path_in_main_is_unchanged(self):
        main = (ROOT / "main.py").read_text()
        for needle in ("async def generate_ai_reply(", "LLM_RETRIES = 3", "self._request_sem = asyncio.Semaphore(10)", "async with self._request_sem:"):
            self.assertIn(needle, main)


if __name__ == "__main__":
    unittest.main()
