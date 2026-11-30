# ARES Uplift architecture (overview)

```
Production Decision (ledger)
 ↓
Decision Evidence (pre-decision snapshot)
 ↓
Response Boundary (actual Telegram send)          phase 5F
 ↓
Outcome (CONTINUED, postbacks, ...)               phase 4
 ↓
Attribution v2 (boundary based)                   phase 5G  ares_attribution/rules_v2.py
 ↓
Prediction vs Outcome                             phase 5H  ares_prediction/
 ↓
ΔState                                            phase 5I  ares_state_delta/
 ↓
Uplift v1 (actions, features, estimator)          phase 5J  ares_uplift/
 ↓
Shadow Uplift (observe, calculate, store)         ares_uplift/capture.py   (flag ARES_UPLIFT_SHADOW_ENABLED, default off)
 ↓
Offline Evaluation (read-only, panel)             ares_uplift/evaluator.py + provider.py
 ↓
500+ unique lead gate + all safety gates          ares_uplift/gates.py
 ↓
Manual Activation (admin + confirmation)          ares_uplift/activation.py, panel tab Uplift
 ↓
Production (kill switch ARES_UPLIFT_ENABLED)      ares_uplift/adapter.py   (interface only, not wired)
```

## Dependency map (producer -> contract -> persistence -> evaluator -> policy -> activation)
- Producers: ledger recorder, Decision Evidence capture, Response Boundary capture, Outcome capture, Shadow, Client State snapshot.
- Contracts (pure): attribution.v1/v2, prediction_outcome.v1, state_delta.v1, features.v1, uplift_evaluation.v1, uplift_shadow.v1, uplift_activation.v1.
- Persistence (append-only, UPDATE triggers, explicit migrations): response_boundaries (applied), prediction_comparisons, uplift_shadow,
  uplift_evaluations, uplift_activation_events (not applied).
- Evaluator: read-only provider -> attribution v2 -> observation -> features -> estimator.
- Policy: locked, fingerprint-verified; recommendation only from ESTIMATED positive uplift; production needs EXPERIMENTAL quality.
- Activation: events replay + gates + kill switch.

## Integration points added to production code (all no-ops by default)
`ares_decisions/recorder.py`: one hook `_uplift_shadow(decision, session_factory)` (flag off). `main.py`: one router mount
(`/api/uplift/*`, admin-guarded). No change to routing, prompts, replies, `send_humanized`, the postback or Shadow code.

## Invariants
Production behaviour is unchanged until all of: kill switch true, ACTIVE by an admin, all gates, locked policy, fresh clean evaluation,
EXPERIMENTAL data quality. Unknown is UNKNOWN. No LLM / network / randomness in any analytic layer. No causal claims: observational data is
labelled OBSERVATIONAL. A missing estimate is None, never 0. Analytics failures never block Telegram.

## Update (phase 5L)
Action identity comes from `ares_uplift/action_mapping.py` (versioned `action-mapping.v2`), not from the routing regime. The mapping version is
part of the locked policy fingerprint and of the evaluation's dataset version, so a mapping change is always visible in the audit trail.
