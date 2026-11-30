# Phase 5K — Uplift activation (manual only)

Code: `ares_uplift/{gates,activation,service,adapter,api}.py`, panel tab **Uplift**.

## Layers that must ALL be open for production influence
`ARES_UPLIFT_ENABLED=true` (kill switch, default false) **and** stored state ACTIVE (admin pressed ENABLE with confirmation) **and**
every gate passing **and** a locked policy **and** a fresh evaluation with zero integrity errors **and** data quality >= the production
bar (`EXPERIMENTAL`) **and** a positive ESTIMATED recommendation. Any failure = fallback to the existing production behaviour.

## States (append-only events, never UPDATE)
Stored: `OFF` (initial), `ACTIVE`, `BLOCKED`. `READY` is derived (not ACTIVE, all gates pass). Each event: previous_state, new_state,
changed_by, changed_at, reason, policy_version, gates snapshot; ids are content hashes; the state is the replay of the chain and a broken
chain is `BLOCKED` and cannot be enabled. OFF = locked (e.g. < 500 leads); a rejected enable attempt is recorded as BLOCKED but the page
shows OFF/BLOCKED honestly (never ACTIVE). Nothing moves OFF -> ACTIVE automatically, at any lead count.

## Gates (all mandatory; one FAIL blocks)
unique_leads >= 500 (unique `chat_id`; 500 is a minimum, not proof of quality) · attribution_v2_operational · response_boundary_integrity ·
outcome_pipeline_operational · eligible_outcomes_nonzero · action_variation (>= 2 actions) · offline_evaluator (above INSUFFICIENT_DATA) ·
no_data_leakage · no_attribution_integrity_errors · policy_locked (fingerprint-verified) · activation_storage.
**Finding:** with the shipped action mapping only `hard -> ADDRESS_OBJECTION` exists, so `action_variation` cannot pass until a second
production behaviour is mapped to a registry action. Uplift therefore cannot be enabled even at 500 leads; this is intended fail-closed behaviour.

## Panel / API (admin session only)
`GET /api/uplift/status` (live read-only), `POST /api/uplift/evaluate` (stores one snapshot), `POST /api/uplift/enable`
(`{"confirm": "ENABLE UPLIFT"}`, re-checks every gate now, 409 + BLOCKED event if any fails), `POST /api/uplift/disable` (ACTIVE -> OFF, or
BLOCKED on an integrity failure; influence stops immediately). The page shows status, `N / 500` leads, metrics, gates, missing gates;
ENABLE is disabled unless all gates pass; confirmation dialogs for enable and disable; DISABLE available when ACTIVE.
Verified by running the page's real JS in node against a fake DOM (button states, confirm, request bodies), **not** in a browser.

## Production adapter (not wired)
`ares_uplift.adapter.select_action(...)` returns a registered `action_id` or None; it is **not called from main.py** because production has no
action lever that accepts registry actions without refactoring the router. When such a lever exists the adapter is the only intended entry.

## Enabling later (separate, manual stages)
1. `python -m ares_uplift.migrate` (dry run), then `--apply`. 2. Optionally `ARES_UPLIFT_SHADOW_ENABLED=true`. 3. Run evaluations.
4. When gates pass, admin presses ENABLE UPLIFT. 5. Only then `ARES_UPLIFT_ENABLED=true` (needs a code path that consumes the adapter).
Rollback: DISABLE UPLIFT in the panel; kill switch false; `python -m ares_uplift.migrate --rollback --apply` removes the tables.

## Update (phase 5L)
`action_variation` now counts distinct registered actions actually observed among eligible samples. With mapping v2 only `BUILD_TRUST`
(via the `safety` trigger) is sample-capable, so the gate cannot pass until more behaviours are recorded as decisions
(`PHASE_5L_ACTION_MAPPING_AUDIT.md`, section 5). The default policy is `uplift-policy.v2`.
