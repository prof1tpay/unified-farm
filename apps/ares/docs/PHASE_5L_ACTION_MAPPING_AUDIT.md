# Phase 5L — Action mapping audit (`action-mapping.v2`, `uplift-policy.v2`)

Code: `ares_uplift/action_mapping.py` (rules + `map_decision` / `map_event`), policy v2 in `ares_uplift/policy.py`, evaluator / capture / gate
updated. Production code (`main.py`, OSINT, router, prompts) is untouched. No flag was changed and no migration applied.

## 1. What the audit found (production code)
| Fact | Evidence | Consequence |
|---|---|---|
| `regime` (casual / hard / agent / retention) changes **neither prompt nor model** | `SYSTEM_PROMPTS` has only the casual prompt (other regimes fall back to it); `MODELS` maps every customer-facing regime to the same model; both flow versions have an empty `prompt_suffix` | a regime is a routing **label of the client's state** (objection stage/markers, offer stage, post-conversion), not an action |
| The only per-message prompt variation recorded in a ledger decision is the non-fixed `trigger` suffix | `_TRIGGER_SUFFIXES`: `safety`, `other_platform` | the only ledger-observable behaviours |
| Onboarding prompt (first 5 client messages) exists but depends on `clients.msg_count` | `get_onboarding_prompt(msg_count)`; the decision stores `messages_count = len(history)`, a different number | not reproducible from the decision record -> UNMAPPED, not guessed |
| Time-of-day suffix, memory / OSINT / state blocks | `get_time_aware_prompt`, `get_ai_config_with_osint` | tone / context, not registry actions |
| Other real behaviours are **not ledger decisions**: follow-up worker, fixed-trigger replies (fraud / driving / working / how_much / why_me / loan), insult block, injection reply, analyst A3, manual mode | `ai_activity` events or no record at all | timestamped events without a decision record, pre-action state snapshot or response boundary |
| The only assignment mechanism is the hash-based flow experiment (`v37` / `v38`) | `experiment_assignment_key` | both arms are identical today (empty suffix): it identifies no action effect |

**Correction of phase 5J:** `regime hard -> ADDRESS_OBJECTION` is withdrawn. Treating a routing label as an action would credit uplift to a
behaviour that did not differ. It stays reproducible only as `action-mapping.v1` (policy v1) for old evaluations.

## 2. Mapping v2 (16 rules: 3 MAPPED, 3 AMBIGUOUS, 10 UNMAPPED)
| Source | Behaviour | Status | Action / candidates | Sample-capable |
|---|---|---|---|---|
| ledger `trigger=safety` | LLM reply with the safety suffix | **MAPPED** | BUILD_TRUST (`llm_reply_safety_suffix`) | yes |
| ledger `trigger=other_platform` | suffix asks how it is going and softly counters the competitor | **AMBIGUOUS** | ASK_QUESTION / ADDRESS_OBJECTION | no |
| ledger `regime=hard / agent / casual / retention` (no trigger) | same prompt, same model | UNMAPPED | `regime_selects_no_distinct_behaviour` | no |
| event `followup_sent` | follow-up worker FU1–FU3 | **MAPPED** | FOLLOW_UP (`followup_worker_fu`) | no (no decision record) |
| event `fixed_trigger:fraud` | licence document + text | **MAPPED** | BUILD_TRUST (`fixed_fraud_license`) | no |
| event `fixed_trigger:how_much`, `why_me` | expectation management / commission disclosure | **AMBIGUOUS** | BUILD_TRUST / ADDRESS_OBJECTION | no |
| event `fixed_trigger:loan`, `driving`, `working` | refusal / polite deferral (a message is sent, so not DO_NOTHING) | UNMAPPED | – | no |
| event `insult_block`, `manual_mode`, `a3` | defensive reply / no event recorded / analyst service | UNMAPPED | – | no |
Rules: trigger beats regime; nothing is inferred from message text; two different behaviours are never merged into one sample action
(`validate_rules` rejects it; BUILD_TRUST from the LLM safety reply and from the fixed fraud reply keep distinct `behaviour_id`s and only the first is a sample).

**Counts:** MAPPED rules 3 -> distinct actions **2** (BUILD_TRUST, FOLLOW_UP), of which **1** is sample-capable (BUILD_TRUST).
Registry actions with no MAPPED behaviour: **7** (DO_NOTHING, ASK_QUESTION, ADDRESS_OBJECTION, CLARIFY_PAYMENT, REGISTRATION_GUIDANCE,
DEPOSIT_GUIDANCE, HUMAN_HANDOFF); ASK_QUESTION and ADDRESS_OBJECTION appear only as ambiguity candidates.

## 3. The `action_variation` gate
It counts **distinct registered actions with at least one eligible sample in the data** (`observed_actions`, from `conversion_by_action`),
and must agree with `metrics.actions`. The registry size is irrelevant (tested with a 59-action registry); unmapped / ambiguous / event-level
behaviours contribute nothing. With the shipped mapping at most one action (BUILD_TRUST) can ever be observed, so the gate **cannot pass yet**.

## 4. Real data on 2026-10-02 (read-only)
Ledger decisions: 4, all `regime=casual`, no trigger, `flow v37 / variant v37` -> 0 mapped, 4 unmapped, 0 eligible samples, 0 observed actions.
`ai_activity`: 13 `followup_sent` (event-level FOLLOW_UP, not samples), 0 `fixed_trigger`, 0 `insult_block`. No synthetic data was used.

## 5. What is needed for `action_variation`
1. At least two distinct sample-capable behaviours. Candidate sources that already exist but are not decisions: follow-ups, fixed-trigger
   replies. They need to be recorded as decisions (decision id, pre-action Client State snapshot, response boundary) — a change in the
   production recording points, i.e. a separate, explicitly authorised phase.
2. Real traffic that actually triggers them (e.g. a client asking whether it is safe) on top of the 500-lead requirement.
3. A randomization source for any non-observational estimate: today there is none (the flow experiment arms are identical).

## 6. Minimal steps to Shadow Uplift (independent of the variation gate)
1. Apply the uplift migration (`python -m ares_uplift.migrate`, dry run first, then `--apply`) — separate step.
2. Set `ARES_UPLIFT_SHADOW_ENABLED=true` (it only observes; with no stored evaluation it records `recommended_action=None, reason=no_evaluation`).
3. Optionally store evaluation snapshots (`POST /api/uplift/evaluate`) so shadow records reference an evaluation.
Shadow will keep recommending nothing until an ESTIMATED positive uplift exists, which needs a randomized control. `ARES_UPLIFT_ENABLED`
stays false throughout.
