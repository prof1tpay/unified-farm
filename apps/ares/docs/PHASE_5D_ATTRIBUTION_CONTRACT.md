# Phase 5D — Attribution v1 Contract

Status: contract + offline pure rules (`ares_attribution/`). Not wired into production, no DB, no persistence, no
clock, no network, no LLM. `OutcomeJoiner`, `outcomes`, Decision Evidence, `main.py` and Programs are untouched.
Requirements come from `docs/PHASE_5A_ATTRIBUTION_AUDIT.md`; no new production event is assumed.

## Purpose
Describe, per observed Outcome, how it relates to the production decisions known for its chat — as a separate
analytical object (`AttributionResult`). Attribution never changes the Outcome, the Decision, its `decision_id`,
Client State, stages or any reply. It is an *observational link*, never a causal claim.

## Relationship Model
| Relationship | Meaning | Method | Confidence | decision_id |
|---|---|---|---|---|
| ATTRIBUTED | observed strictly after one decision, linked DIRECT or TEMPORAL | DIRECT / TEMPORAL | HIGH / LOW | set |
| NOT_ATTRIBUTED | no eligible decision (none in chat, outside window, decision interrupted) | NONE | NONE | null |
| PRE_DECISION | observed before, or exactly at, the decision time | NONE | NONE | null |
| AMBIGUOUS | several decisions equally eligible — no winner is chosen | NONE | NONE | null (candidates listed) |
| INELIGIBLE | structurally not attributable (see below) | NONE | NONE | null |
| UNKNOWN | cannot be decided from what is known | NONE | NONE | null |

`method != NONE ⇔ relationship == ATTRIBUTED` is enforced by the contract, as is
"an ATTRIBUTED outcome is strictly after its decision". `reason` is a code from a closed vocabulary, valid only for its
relationship (e.g. `outside_window`, `observed_at_decision_time`, `multiple_eligible_decisions`,
`window_unknown_for_outcome_type`, `explicit_decision_chat_mismatch`, `before_reply_completed`, …).
`attribution_id` is a deterministic content hash, verified on `from_dict` (tamper-evident). Fields: `attribution_id,
decision_id, outcome_id, relationship, method, confidence, observed_at, decision_created_at, reason, metadata,
contract_version ("attribution.v1")`. `decision_id`/`decision_created_at` are null unless ATTRIBUTED (an AMBIGUOUS
result carries `metadata.candidate_decision_ids`, sorted, ≥2).

## Direct Attribution
Applies when the Outcome carries a `decision_id`. Then temporal rules are **never** used and there is no fallback.
Checks in order: outcome type supported (else INELIGIBLE) → decision known (else UNKNOWN, `explicit_decision_unknown`) →
same chat (else INELIGIBLE) → `observed_at > decision.created_at` (else PRE_DECISION; timestamps are never corrected)
→ `observed_at > reply_completed_at` when that is known (else INELIGIBLE) → ATTRIBUTED / DIRECT / HIGH.
The window does not apply to an exact link: windows only guard guesses. No production source emits a `decision_id` on
an Outcome today, so this path is currently exercised only by tests.

## Temporal Attribution
Only without `decision_id`. All must hold at once:
1. same chat; 2. outcome strictly after the decision; 3. decision inside the outcome type's window (upper bound inclusive);
4. no stronger correlation (an explicit `decision_id` always routes to DIRECT); 5. the decision is not interrupted:
a follow-up / fixed-trigger / insult-block event in the same chat strictly between decision and outcome removes it
(these exist today as timestamped `ai_activity` events; manual mode has none); and, when `reply_completed_at` is known,
the outcome must come after the reply finished (audit R1/R2).
Then: exactly one decision left → ATTRIBUTED / TEMPORAL / LOW; two or more → AMBIGUOUS. There is no "nearest",
"latest" or "highest score" selection anywhere (guarded by tests).

## Pre-Decision Events
`observed_at < decision.created_at` → PRE_DECISION even when the chat matches. A decision created later than the outcome
is simply not a candidate for it; an outcome is PRE_DECISION only when *no* same-chat decision precedes it.

## Ambiguity
Several eligible decisions → AMBIGUOUS with the sorted candidate ids. Typical in active chats: with the current
information (see Known Limitations) most CONTINUED outcomes after ≥2 decisions inside 12 h are AMBIGUOUS, by design.

## Intervening Decisions
D1 → D2 → Outcome with both eligible → AMBIGUOUS (D2 is not chosen because it is last). The audit's "interval ends at
the next decision" rule is **not** applied in v1: it is only safe once the reply-completion time exists (audit S1),
because a message sent while reply D1 is still being typed would otherwise be credited to D2/D1 wrongly.
An outcome between D1 and D2 has only D1 as candidate (D2 does not exist yet at that time).

## Time Boundaries
- `observed_at == decision.created_at` → PRE_DECISION (`observed_at_decision_time`): ties are not "after", the order is
  unknowable at clock resolution. One microsecond later is attributable.
- Window: `observed_at − created_at ≤ window` (inclusive); one microsecond beyond → NOT_ATTRIBUTED (`outside_window`).
- Interruption exactly at decision time or at outcome time does not interrupt (strictly between only).
- All datetimes are timezone-aware; a naive datetime is a `ContractError` (never converted, never UNKNOWN-guessed).
  Different offsets are compared as instants.

## Confidence
A typed category about the *link*, never a score: DIRECT → HIGH, TEMPORAL → LOW, everything else → NONE. No numeric
value exists in the contract. The Outcome's own source confidence is neither read nor combined.

## Current Supported Outcomes
Policy table `DEFAULT_POLICY` (explicit; a type that is absent is INELIGIBLE, there is no implicit default window):
| Outcome type | Temporal policy | Reason |
|---|---|---|
| CONTINUED | WINDOW 12 h | first bot follow-up fires 12 h after the user's last message (`_FOLLOWUP_DELAYS_HOURS[1]`); later continuation has a competing cause |
| REGISTRATION | UNKNOWN | conversion lag unbounded, no real data (audit R4) |
| PAYMENT_ATTEMPT | UNKNOWN | same |
| DEPOSIT | UNKNOWN | same |
| DROPPED | DIRECT_ONLY | only an admin "lost" label exists: manual, not an observed reaction |
PAYMENT_SUCCESS, PAYMENT_FAILED, HUMAN_HANDOFF, UNKNOWN: INELIGIBLE (production emits no such events). `UNKNOWN` means
"no temporal attribution is claimed", not "zero effect". Policies are data: a different `AttributionPolicy` can be passed
in (tests do) without touching the rules.

## Known Limitations
- No `reply_completed_at` / outbound message ids in production (audit S1): the lower bound is the decision time, every
  attributed result carries `caveats: ["reply_boundary_unavailable"]`, and in-flight messages (R1) can still be credited.
- Conversion outcomes (registration/payment/deposit) cannot be attributed temporally until a window is derived from real
  data; postbacks carry no `decision_id`, so today they are UNKNOWN.
- Follow-up/fixed-trigger/insult interruptions must be supplied by the caller; operator messages and manual mode are
  invisible (no events), so those interruptions cannot be detected.
- Partner clock skew (±300 s) and 1 s Telegram resolution (audit R5/R7) are inputs' properties; this layer compares what it
  is given and does not repair it.
- Single attachment per outcome: no multi-touch, by design.

## Future Work (not built)
Interval rule ("ends at the next decision / interruption") once S1 exists; one-per-decision CONTINUED ("first message
after the reply"); windows per conversion type from real data; decision_id carried in the partner link (audit S2);
a structured handoff event; reporting of attribution levels. Each needs its own phase.
Not to be built: LLM attribution, scoring, causal claims, uplift, bandit, automatic policy, production decision changes.
