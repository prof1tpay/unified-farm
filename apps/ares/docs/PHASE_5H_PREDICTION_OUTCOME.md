# Phase 5H — Prediction vs Outcome

Code: `ares_prediction/` (`contract.py`, `evaluator.py`, `store.py`, `repository.py`, `migrate.py`). Observational only; no causal claims.

## What a "prediction" is here
Only an expectation that **already exists** in production data. Today that is one thing: Shadow `momentum.direction`
(`RISING | FALLING | STABLE`). `expectation.v1` (a documented, versioned definition, not a model): `RISING -> expect CONTINUED`;
`FALLING` / `STABLE` -> no stated expectation. A Shadow row without a valid direction produces **no** prediction. Nothing is fabricated.

## Observation status per decision (`observe_decision`)
- `OBSERVED` — an outcome of a target type is ATTRIBUTED (attribution v2) to the decision.
- `NO_OUTCOME` — the observation window is over, the outcome pipeline had evidence of running (earliest known outcome precedes the
  decision's boundary), nothing attributable and nothing unresolved. **Neutral**: never counted as a negative outcome.
- `UNKNOWN` — no SENT boundary / window still open / ambiguous or unresolved attribution / window unknown for a target type /
  no evidence the outcome pipeline was running.

## Comparison (`prediction_outcome.v1`)
`relation` is meaningful only for OBSERVED with a stated expectation: `CONSISTENT | DIFFERENT`; otherwise `NOT_COMPARABLE`.
A prediction recorded **after** the outcome is never compared (`prediction_recorded_after_outcome`). This is a comparison of a stated
expectation with an observation, not a measure of model accuracy.

## Persistence
`prediction_comparisons` (append-only, UPDATE trigger, migration dry-run by default). A later evaluation is a new row. **Not applied
to production** in this phase.

## Limitations
One expectation source; one mapped outcome type. Shadow momentum is computed after the reply from data up to the decision, so its
`as_of` is the decision time while `recorded_at` is later.
