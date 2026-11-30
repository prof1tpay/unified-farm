# Psychology Engine (HARD mode intelligence layer) — phase 1: SHADOW ONLY

## Why it exists
HARD mode answers objections. Until now the choice of *how* to handle an objection was implicit in the prompt. The Psychology Engine makes it explicit and auditable:
structured signals in → a `PsychologicalAssessment` and a **strategy label** out. It does not write replies. The existing ARES response generation stays responsible for wording.
It is **not a new mode**: CASUAL / HARD / ANALYST / RETENTION / AGENT are unchanged; the engine is active only when the production regime is `hard`
(`select_ai_route` → stage objection / blocked / hesitation, or text objection markers → `MODE_HARD`).

## Where it sits
```
Client State → Evidence → Psychology Assessment → Decision Engine → Action → Response Boundary → Outcome → ΔState → Uplift
                              ▲ phase 1 stops here (observed and stored; nothing downstream reads it)
```
Hook: `ares_decisions/recorder.py` calls `ares_psychology.shadow.schedule_assessment(decision, session_factory)` after the ledger write (same pattern as Evidence and Shadow Uplift).
`main.py` has no engine call (one read-only router mount only). Eligibility: `regime == hard` and `decision_path == llm_reply`. Fixed-trigger and follow-up decisions never reach it.

## Package `ares_psychology/`
`contracts` (versions, vocabularies, KnowledgeCard, Signals, PsychologicalAssessment) · `knowledge` (cards) · `registry` (immutable, manifest) · `classifier` (rules) ·
`strategy` (plan table) · `safety` · `engine` (pure) · `shadow` (flagged background hook) · `store/migrate/repository` (append-only table) · `api` (read-only).

## Knowledge schema
Each card: `principle_id, version, domain, principle, mechanism, description, applicability, contraindications, expected_effect, candidate_strategies, evidence_level,
population, source, source_type, limitations` + `role`. 25 cards in `psychology.v1` over 9 domains (cognitive, behavioral economics, persuasion, negotiation, consumer decision
making, conversation analysis, trust/uncertainty, objection handling, manipulation/dark psychology).
- **Evidence levels:** `established` (replicated / meta-analysed in the stated population), `mixed` (heterogeneous or contested), `theoretical` (framework, limited tests),
  `hypothesis` (untested or refuted). An assessment's `evidence_level` is its **weakest** supporting principle.
- **Roles:** `strategy_input` (may inform a strategy), `recognition_only` (recognise pressure patterns / risk, never chosen as a tactic), `not_adopted` (popular claim recorded so it is not used:
  ego depletion as a lever, NLP-style covert influence, Dark Triad inference about a person from chat).
- Manipulation / dark-psychology cards are never strategy inputs; hypotheses are never strategy inputs (enforced by `KnowledgeCard.validate`).
- Sources are citations to read, not effect sizes for this deployment. **No conversion figures are derived from them**, and populations rarely match Spanish-speaking Telegram leads (each card says so).

## Versioning and reproducibility
`psychology_knowledge_version = psychology.v1`, `psychology_engine_version = psychology-engine.v1`, `strategy_version = strategy.v1`; every assessment also stores the registry
**fingerprint**. `manifest.json` pins every `id@version` to its content hash; `verify_manifest` (and a test) fails if a card is edited in place or removed. A change is a new card
version (`version + 1`) next to the old one, then a deliberate manifest update (`python3 -m ares_psychology.registry`). `assessment_id` is a content hash of signals + fingerprint +
versions, so the same input under the same versions gives the same id and the same output.

## Assessment contract
`assessment_id, client_state (the used signals), detected_mechanisms[], relevant_principles[], psychological_state, uncertainty, trust_signal, resistance_type,
recommended_strategy, alternative_strategy, avoid_strategies[], confidence, evidence_level, knowledge_version (+ fingerprint), engine_version, strategy_version, safety_flags[], why[]`.
Strict `to_dict/from_dict`. Strategies: CLARIFY, REDUCE_UNCERTAINTY, BUILD_TRUST, ASK_DIAGNOSTIC_QUESTION, ADDRESS_OBJECTION, SIMPLIFY_CHOICE, PROVIDE_EVIDENCE, REPAIR_TRUST, SLOW_DOWN,
CONTINUE_NORMAL_FLOW. (`REPAIR_TRUST` exists but v1 rules never select it: it needs evidence of a prior breach, which no current signal gives.)

## Classifier (deterministic, rule-based)
Inputs are only structured signals: stage (canonical), intent, sentiment, complexity, messages_count, trigger, objection marker, and — when present — blocker, trust, payment signal,
contradiction, momentum, risk flags. At decision time only the first group exists (Evidence / Shadow signals appear after the decision), so today most assessments are expectedly thin.
The **regime label is not evidence**, and **region / personal characteristics are not inputs**. Each cue has a named weight; scores per resistance type; generic objection cues
corroborate a specific cause instead of competing with it. `confidence` = rule strength × signal coverage, capped at 0.8: **it is not a probability**.

## Safety
No false urgency, fabricated scarcity or social proof, false claims, exploitation of sensitive traits, pressure after refusal or guilt-tripping — all are listed in every assessment's `avoid_strategies`.
Vulnerability signals (minor, self-exclusion, financial distress) → persuasion suppressed, `SLOW_DOWN`. Insufficient data → `unknown/insufficient_data`, no mechanism asserted.
Conflicting signals (two close causes, explicit contradiction, a high trust signal against a trust concern) → `conflicting`, no mechanism, `ASK_DIAGNOSTIC_QUESTION`, low confidence.
Wording must be hedged (`possible` / `likely` / `insufficient_data` / `unknown`); absolute claims about a client are rejected (`safety.check_wording`).

## Production boundary
Observation only: `ARES_PSYCHOLOGY_SHADOW_ENABLED` (default off) → background task, append-only `psychology_assessments` (one row per decision), circuit breaker, no effect on the reply,
action, Client State, Policy or Uplift. A failure anywhere is logged and ignored. Table creation is an explicit migration (`python3 -m ares_psychology.migrate [--apply] [--rollback --apply]`),
never implicit. Panel: read-only PSYCHOLOGY block in the Lead Journey drawer (`GET /api/psychology/{chat_id}`); no controls.

## Future (not implemented)
- **Uplift:** an assessment's strategy could be recorded next to the action as a covariate; mapping strategies to Action Registry actions needs a separate, versioned mapping (strategy ≠ action).
- **Experiments:** causal claims need randomised assignment recorded with probabilities (see the identical v37/v38 arms audit). A future test should randomise *whether* the strategy is
  passed to response generation, store the assignment before the reply, and measure via Boundary → Outcome → ΔState; until then everything here is observational.
- Richer signals: read Evidence / Shadow signals for the same decision after they are stored (a second, later assessment) rather than blocking the reply path.
