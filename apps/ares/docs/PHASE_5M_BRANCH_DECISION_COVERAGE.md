# Phase 5M — Branch decision coverage (observability, not Uplift)

Goal: make every real production behaviour that can become an action observable end to end —
`Decision → action → Response Boundary → Outcome` — for NEW traffic only. Uplift is untouched and stays closed
(`ARES_UPLIFT_ENABLED` and `ARES_UPLIFT_SHADOW_ENABLED` unset, no uplift migration applied). `action-mapping.v2` is kept; `regime` is still not an action;
`hard → ADDRESS_OBJECTION` stays withdrawn; the registry was not extended.

## 1. Audit of every response path found in `main.py`
Columns: D = Production Decision exists, ID = decision_id, S = Client State snapshot, B = Response Boundary, A = deterministic action, O = later Outcome linkable
(boundary-based attribution). "Before" is the state at the start of this phase; "after" is the new code (decisions are written only for new traffic).
| # | Path (code) | Before D / ID / S / B | After D / ID / S / B | Action (mapping v2) | O | Decision |
|---|---|---|---|---|---|---|
| 1 | LLM reply (`on_message` → `generate_ai_reply` → `send_humanized`) | yes / yes / yes / yes | unchanged | `trigger=safety` → BUILD_TRUST (sample); `other_platform` AMBIGUOUS; otherwise UNMAPPED (regime is a label) | yes | no change |
| 2 | Follow-up worker (`_followup_worker_tick`, FU1–FU3) | no (only the `followup_sent` event) | yes (`decision_path=followup`, stage in branch metadata) / yes / no (the worker has no client state; recorded as unavailable, not fabricated) / yes (boundary on the returned message) | FOLLOW_UP (sample-capable) | yes | **recorded** |
| 3 | Fixed trigger, regular (`how_much`, `why_me`, `loan`, `driving`, `working`) | no / no / – / no | yes (`decision_path=fixed_trigger`, `trigger` = production trigger name) / yes / yes / yes | how_much, why_me AMBIGUOUS; loan, driving, working UNMAPPED | yes | **recorded** (observability; no sample) |
| 4 | Fixed trigger `fraud` (licence document after a 60 s pause) | no | yes, decided before the pause / yes / yes / yes (3 reply sites, one hook) | BUILD_TRUST **mapped but not sample-capable** | yes | **recorded** |
| 5 | Insult "dumb reply", troll-forget reply | no | unchanged | UNMAPPED (defensive replies) | – | not recorded: no registry action, no safe value |
| 6 | Injection reply, voice-failure replies, admin budget reply, photo reply | no (`send_humanized` gives an unlinked boundary where used) | unchanged | UNMAPPED | – | not recorded |
| 7 | Manual mode / human takeover | no reply, no event, no timestamp | unchanged | **UNMAPPED** (`HUMAN_HANDOFF` needs a real event; the toggle is not logged) | – | **BLOCKED**: needs a production event that does not exist |
| 8 | Analyst A3, internal health monitor | analysis / admin notifications | unchanged | not conversational | – | out of scope |

## 2. What changed (all hooks are sync, non-blocking, fail-safe, no-ops when the ledger / boundary flag is off)
- `ares_decisions/branches.py`: `record_branch_decision(path, …)` writes a normal ledger decision with `decision_path` ∈ {`fixed_trigger`, `followup`}; fields that do not apply
  (regime, model, flow) stay UNKNOWN (NULL with a reason); no text is stored or classified. `recorder.build_decision` gained optional `decision_path` / `extra_metadata`
  (defaults reproduce the LLM-path record byte for byte).
- `main.py`: one import, one record call per branch placed **before** the existing send (fixed: before the 60 s pause and the typing delay; follow-up: before the send block),
  and the 8 existing send calls now keep their result (`x = await <same call>`) so one boundary hook per branch can run right after the send. Texts, order and timing of replies
  are unchanged; a failed send behaves exactly as before (a decision without a boundary is simply not measurable).
- `ares_attribution`: `Interruption.source_decision_id` — a decision recorded as an interrupting action never interrupts itself; the uplift provider derives FOLLOWUP /
  FIXED_TRIGGER interruptions from these decisions and stops using the matching `ai_activity` events from the moment the branch is recorded (no duplicate).
- `ares_uplift/action_mapping.py` (version string kept, rule set fingerprinted): ledger rules for `followup` and for the fixed triggers (see §3); the fingerprint is part of the
  evaluation's dataset version, so a rule change is visible even with the same version.
- `ares_uplift/audit.py`, `ares_uplift/experiments.py`: offline coverage audit and the v37/v38 experiment audit.

## 3. Mapping decisions
- **Follow-up → FOLLOW_UP, sample-capable.** The branch is identified by the production code path; FU1–FU3 are one behaviour family (the stage is kept in metadata).
- **Safety / fraud.** `trigger=safety` (LLM reply with the safety suffix) already holds BUILD_TRUST's single sample slot. The fixed fraud reply is deterministically a trust
  response, but it is a different mechanism (static licence document, no LLM); sharing one arm would mix two treatments, so it is MAPPED to BUILD_TRUST but
  **not sample-capable** (`mapped_not_sample_capable:second_behaviour_for_same_action`). Making it a sample would need arm identity at behaviour level (a separate decision).
- `how_much`, `why_me`: AMBIGUOUS (trust or objection handling); `loan`, `driving`, `working`: UNMAPPED (a deferral is a message, so not DO_NOTHING).
- Mapping totals: 23 rules — 5 MAPPED, 5 AMBIGUOUS, 13 UNMAPPED; sample-capable actions 2 (BUILD_TRUST via the LLM safety reply, FOLLOW_UP).
  Registry actions never mapped: DO_NOTHING, ASK_QUESTION, ADDRESS_OBJECTION, CLARIFY_PAYMENT, REGISTRATION_GUIDANCE, DEPOSIT_GUIDANCE, HUMAN_HANDOFF.

## 4. `action_variation` gate
Unchanged: it counts distinct registered actions with at least one **eligible sample** (a decision with a sample-capable mapped action, a valid SENT boundary and a measurable
outcome status). Event-only behaviours, the 13 historical `followup_sent` events, ambiguous / unmapped decisions and the size of the registry contribute nothing. With the
shipped mapping it can be met only by real traffic containing both a `safety`-trigger LLM reply and a follow-up (plus the 500-lead requirement and the other gates).

## 5. Experiments (v37 / v38)
`FLOW_VERSIONS`: both arms have an empty `prompt_suffix` → `IDENTICAL_ARMS`, **NON_CAUSAL**, `CONTROL_UNAVAILABLE`. They are not used for causal uplift and no randomness was
added. Even with different arms the assignment (hash-based) is not recorded with probabilities, so it would still not be a usable control.

## 6. Offline audit of the current real state (read-only, 2026-10-02; branch recording starts with the next real traffic)
| Item | Value |
|---|---|
| total decisions | 4 (all `llm_reply`; 0 branch decisions yet: nothing is back-filled) |
| sample-capable actions (mapping) | 2: BUILD_TRUST, FOLLOW_UP |
| observed mapped actions (eligible samples) | 0 |
| decisions with a SENT boundary | 1 of 4 (25 %; 100 % since boundary capture began) |
| decisions with attributable outcomes | 0 (2 outcomes, 0 attributed) |
| action variation | FAIL (0 of 2 needed) |
| causal readiness | NOT_CAUSAL_READY (control unavailable, identical experiment arms, INSUFFICIENT_DATA) |

## 7. Not done / blocked
HUMAN_HANDOFF (no event), insult / troll / injection / voice / budget / photo replies (no registry action), behaviour-level sample arms, any historical back-fill, any Uplift
activation. Migrations: none needed (`decision_path` and `trigger` already exist in `production_decisions`).
