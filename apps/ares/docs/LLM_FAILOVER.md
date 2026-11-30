# LLM Failover (multi-key slots) — phase 1: architecture + dry-run only

**Status:** infrastructure exists in `ares_llm_router/`; it is **not wired into production**, there are **no real keys**, and **no real API call** is ever made by it.
Defaults: `LLM_ROUTER_ENABLED=false`, `LLM_FAILOVER_ENABLED=false`, `LLM_DRY_RUN=true`. With the router off, the existing path (`generate_ai_reply` → `llm.generate`) runs exactly as before.

## What it is (and is not)
One question: *which execution slot runs this request?* — `PRIMARY`, `SECONDARY` or `EMERGENCY`.
**SECONDARY = same provider + same model + a different credential slot.** It is not another model and not another intelligence. The router knows nothing about prompts,
psychology, sales strategy, Client State, Uplift, Policy, Telegram or leads, and it performs no network I/O: the provider call is injected.
```
ARES decision → existing prompt / model selection → [LLM Router: slot?] → PRIMARY | SECONDARY | EMERGENCY → response
```

## Audit of the current path (unchanged)
Prompt built in `on_message` / `apply_flow_version`; model chosen by regime (`MODEL_BY_REGIME`) before the call; `llm.generate()` posts to OpenRouter (`LLM_BASE_URL`) with the single
`LLM_API_KEY`, up to `LLM_RETRIES=3` internal retries (429 honours `Retry-After` ≤30 s), timeouts 90/10/60 s, a global semaphore of 10. `generate_ai_reply` has an existing
**model** fallback (to the CASUAL model) — a different mechanism from key-slot failover. The Ledger records `model`, `intended_model`, `used_fallback`.

## Slots and configuration (env names; values are never stored)
`LLM_{PRIMARY|SECONDARY|EMERGENCY}_{PROVIDER,MODEL,KEY,ENABLED,TIMEOUT,MAX_CONCURRENCY}`, `LLM_LIMITS_SHARED_ACROSS_KEYS` (`true|false|unknown`, default unknown),
`LLM_EMERGENCY_ALLOW_DIFFERENT_MODEL` (default false). A slot keeps only the **name** of its key variable and whether it is present. PRIMARY falls back to the existing
`LLM_API_KEY` *by name*. A slot `MODEL` left empty means "the model the existing selection chose" (same-model by construction).

## Same-model guarantee
`config.validate` rejects a configuration for SAME_MODEL_FAILOVER when SECONDARY differs from PRIMARY in provider or model, when key slots are not unique, when SECONDARY uses
PRIMARY's credential, or (unless explicitly allowed) when EMERGENCY serves a different model. At request time a slot whose pinned model differs from the request's model is never used.
An invalid configuration makes SECONDARY ineligible; it never silently fails over onto another model.

## Routing and failover policy
NORMAL → PRIMARY. PRIMARY not routable (`OVERLOADED` / `UNAVAILABLE`) → SECONDARY. SECONDARY not routable → EMERGENCY. No slot → controlled failure (no call is made).
A slot must also be enabled, have its key (dry-run simulates presence; real mode needs it), and non-primary slots need `LLM_FAILOVER_ENABLED`.
Failure kinds: `RATE_LIMIT, TIMEOUT, PROVIDER_5XX, CONNECTION_ERROR, OVERLOAD, UNKNOWN_ERROR` trigger failover; `LATENCY_THRESHOLD` is a **slow success** that only informs health for
NEW requests. **At most one failover per request** (2 attempts total, never the same slot twice, never a loop): PRIMARY fail → next eligible slot → fail → controlled failure.
A running request is never moved between keys; health changes affect only new requests. Capacity is reserved synchronously at admission so concurrent requests see each other's load.

## Health states (deterministic thresholds, not tuned on real data)
`HEALTHY`, `DEGRADED` (recent latency ≥ 8 s, or error rate ≥ 25 % over ≥ 4 events), `OVERLOADED` (active ≥ max_concurrency, rate-limit/overload cooldown 30 s, or latency ≥ 20 s),
`UNAVAILABLE` (disabled, 3 consecutive failures → 60 s cooldown then a probe, or error rate ≥ 60 %). Tracked per slot: `active_requests, recent_latency, error_count, timeout_count,
rate_limit_count, last_error`. Clock is injectable.

## Dry-run
`./scripts/test_llm_failover.sh [--json]` (scrubbed environment via `env -i`; simulated provider; configuration built in code with absent keys; sockets blocked while it runs; exit 0
only if every case passes with zero socket attempts). Cases: healthy→PRIMARY; overloaded→SECONDARY; timeout→SECONDARY; 429→SECONDARY (and the next NEW request goes straight to it);
both unavailable→EMERGENCY or controlled failure; both fail→exactly 2 attempts; **20 concurrent with PRIMARY capacity 10 → PRIMARY 10 / SECONDARY 10 / EMERGENCY 0**; 30 concurrent;
deterministic error-rate; event-based failover (running requests stay, new ones move); shared-limits unknown ⇒ capacity scaling not guaranteed.
Simulation knobs: `primary_latency_ms, secondary_latency_ms, primary_error_rate, primary_capacity, requests`.

## Future real-key activation (not done)
1. Add `LLM_SECONDARY_KEY` (and optionally `LLM_PRIMARY_KEY`); set `LLM_PRIMARY_PROVIDER/MODEL`, `LLM_SECONDARY_PROVIDER/MODEL` equal; set `LLM_LIMITS_SHARED_ACROSS_KEYS` once known.
2. Add the adapter: a thin wrapper that calls `ares_llm_router.failover.execute(router, call)` around the existing `llm.generate` HTTP call (the call reads the key from the slot's `key_env`),
   inside one reviewed `main.py` integration point; keep the legacy path when `LLM_ROUTER_ENABLED=false`. Disable the in-`generate` retry loop for routed requests so that failover is the only retry.
3. `LLM_DRY_RUN=false`, `LLM_FAILOVER_ENABLED=true`, `LLM_ROUTER_ENABLED=true` — each a separate explicit decision.

## Limitation: shared provider quotas
Two keys are **not** assumed to be two rate-limit pools. Many providers (including aggregators) limit per account, organisation or IP. `limits_shared_across_keys` is
`unknown` by default and `capacity_scaling_guaranteed` is true only when it is explicitly `false`. When unknown or shared, a SECONDARY key helps with key-level problems
(revocation, per-key limits) but must not be counted as extra capacity.

## Observability and Decision Ledger
`HealthTracker.snapshot()` exposes state and counters per slot. The future per-decision metadata (`LedgerMetadata.to_dict()`): `llm_provider, llm_model, llm_key_slot, fallback_used,
fallback_reason, primary_latency_ms, secondary_latency_ms` — plain JSON for the existing Ledger `metadata` field; **no schema change and no migration**, and the recorder is not touched in this phase.
`fallback_used` here means "served by a non-PRIMARY slot"; it is distinct from the existing `used_fallback` (model fallback).
