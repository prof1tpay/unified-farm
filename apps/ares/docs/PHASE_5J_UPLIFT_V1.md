# Phase 5J — Uplift v1 (offline + Shadow)

Code: `ares_uplift/` (`actions, contract, features, estimator, evaluator, provider, policy, store, repository, migrate, capture`).
Uplift influences nothing in this phase.

## Action registry (`actions.v1`)
Stable ids (`DO_NOTHING, ASK_QUESTION, BUILD_TRUST, ADDRESS_OBJECTION, CLARIFY_PAYMENT, REGISTRATION_GUIDANCE, DEPOSIT_GUIDANCE,
FOLLOW_UP, HUMAN_HANDOFF`), each with description and version; extensible by creating a new immutable registry. The mapping from what
production really did is explicit and **partial**: regime `hard` -> `ADDRESS_OBJECTION`; `agent`, `casual`, `retention` are unmapped
(unknown, never guessed). Consequence: with today's mapping at most **one** action can ever appear in the data.

## Control and semantics
`DO_NOTHING` is the baseline action, **not** a control group by itself. A control needs randomization information; none exists
anywhere in production -> `control_status = CONTROL_UNAVAILABLE`, no uplift is estimated (value `None`, never 0).
`uplift(A) = rate(A) − rate(randomized control)`; `rate = observed / (observed + no_outcome)`; UNKNOWN samples are excluded and counted.
Data quality: `INSUFFICIENT_DATA` (< `min_samples_per_arm` eligible) / `OBSERVATIONAL` (enough samples, not randomized: associations,
never a proven causal uplift) / `EXPERIMENTAL` (randomized control + arm >= min) / `CAUSAL_READY` (EXPERIMENTAL + recorded assignment
probabilities; unreachable from today's data).

## Features (`features.v1`)
Only the Client State snapshot embedded in the decision (pre-action): stage (canonical), intent, sentiment, region, messages.
Each feature has id, value, source, observed_at; `observed_at <= decision time` is enforced and a closed id/source set makes outcome /
deposit / future state / post-action evidence inexpressible (`LeakageError`). An independent audit re-validates vectors. No PII.

## Estimator `estimator.v1`
Deterministic, offline, versioned, no LLM / network / randomness / production imports: a marginal observed-rate difference (not a
model). Stored with every evaluation: estimator, feature, policy and dataset versions, evaluation timestamp (an argument, never read from
a clock), data quality, sample count.

## Offline evaluator and provider
Read-only (`SELECT` only, `SET TRANSACTION READ ONLY` on PostgreSQL), bounded (exact SQL aggregates + most-recent row windows, `truncated`
flag). Reports unique leads, decisions, response boundaries, outcomes, attributed outcomes, actions, eligible / control / treatment
samples, conversion by action, uplift estimates, data quality, coverage, missing signals and integrity counters. No ranking, no leaderboard.

## Shadow Uplift
For each recorded decision (hook in the ledger recorder, like Decision Evidence): features, recommendation from the latest stored
evaluation (`recommended_action`, `alternative_action`, `estimated_uplift`, `data_quality`, `policy_version`, reason) stored append-only,
one per decision. Flag `ARES_UPLIFT_SHADOW_ENABLED` (default off). It never changes a reply; every failure is logged and swallowed.

## Persistence
`uplift_shadow`, `uplift_evaluations`, `uplift_activation_events`: append-only, UPDATE triggers, migration dry-run by default
(`python -m ares_uplift.migrate`). **Not applied** by this build.

## Real data on 2026-10-02 (read-only evaluation)
1 unique lead, 4 decisions, 2 outcomes, 1 SENT boundary, 0 attributed, 0 eligible samples, all 4 decisions unmapped actions,
`INSUFFICIENT_DATA`, `CONTROL_UNAVAILABLE`. This is expected and is not evidence about quality.

## Update (phase 5L)
The mapping `regime hard -> ADDRESS_OBJECTION` described above is **withdrawn**: the audit found that regimes select no distinct prompt or model.
`action-mapping.v2` (policy `uplift-policy.v2`, now the default) maps by the recorded `trigger` only; see `PHASE_5L_ACTION_MAPPING_AUDIT.md`.
