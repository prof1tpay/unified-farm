# Phase 5E — Offline Attribution Evaluation

What this is: the existing Attribution v1 rules (`ares_attribution`, phase 5D, default policy) applied, read-only, to the data
that exists in the production database on 2026-10-02. It shows **what the deterministic rules do on this data** — nothing else.
No ML, no scoring, no prediction, no causal claim; no attribution was written anywhere.

## Sample size warning (read first)
**1 outcome, 3 decisions, 1 chat.** Every decision is a smoke-test decision in the owner's own test chat, and the single
outcome is a Telegram "CONTINUED" event from the same test conversation. This is a demonstration that the pipeline runs and
that the guards hold, **not** evidence about attribution quality or coverage on real traffic. No percentage below should be
read as a rate.

## How it was run
`evaluate_from(SqlReadOnlyProvider)`: `SELECT`-only reads of `production_decisions`, `outcomes` and `ai_activity`
(follow-up / fixed-trigger / insult-block events, used as interruptions) inside a PostgreSQL `SET TRANSACTION READ ONLY`
session, then the pure `attribute_all`. Row counts before and after (11 tables: `production_decisions, decision_evidence,
outcomes, shadow_decisions, partner_programs, ai_activity, audit_logs, users, dialogs, postback_events, funnel_events`) are
identical: **no writes**. Temporal-integrity guards ran on every result (1/1 checked, 0 violations). No migration, flag or
service restart was involved.

## Dataset
| Item | Count |
|---|---|
| Decisions (`production_decisions`) | 3 (2026-10-02 07:09:43, 09:50:01, 10:13:36 UTC) |
| Outcomes (`outcomes`) | 1 (CONTINUED, 2026-10-02 10:13:29 UTC, no `decision_id`) |
| Chats / users | 1 |
| Interruption events read (`followup_sent` ×13; no fixed_trigger / insult_block rows) | 13 (2 users; for this chat the latest are 2026-10-01 11:27 and 2026-10-02 02:32 UTC — both before the first decision) |
| Unreadable rows (decisions / outcomes / interruptions) | 0 / 0 / 0 |
| Other source data present but not an Outcome | `postback_events`: 2 (`visit`, August; no outcome type); `funnel_events`: 0 |

Outcome capture has existed only since 2026-10-02 10:12 UTC, and no conversion postback (`register_complete`,
`deposit_attempt`, `deposit_success`) has ever been received, so there are no conversion outcomes at all.

## Attribution Coverage (denominator = 1 outcome)
| Relationship | Count | Percent of 1 |
|---|---|---|
| ATTRIBUTED | 0 | 0.0 |
| PRE_DECISION | 0 | 0.0 |
| AMBIGUOUS | 1 | 100.0 |
| UNKNOWN | 0 | 0.0 |
| INELIGIBLE | 0 | 0.0 |
| NOT_ATTRIBUTED | 0 | 0.0 |

## By Outcome Type (only types present)
| Type | total | attributed | ambiguous | pre-decision | unknown | ineligible | not attributed |
|---|---|---|---|---|---|---|---|
| CONTINUED | 1 | 0 | 1 | 0 | 0 | 0 | 0 |

No REGISTRATION, PAYMENT_ATTEMPT, DEPOSIT, DROPPED or other type exists in the data.

## By Method
DIRECT 0 · TEMPORAL 0 · NONE 1.

## Temporal Distribution (decision → outcome latency)
No result is ATTRIBUTED, so there is **no latency data**: count 0, min/max/median not defined (reported as null, not 0).
The fixed buckets (`<=1m, 1m-5m, 5m-30m, 30m-2h, 2h-12h, >12h`) are all 0. No distribution is claimed.

## What happened with the one outcome
CONTINUED at 10:13:29. Candidate decisions: `pd_2b2cafde…` (07:09:43, 3 h 04 m earlier) and `pd_843f9769…` (09:50:01,
23 m earlier); both are inside the 12 h CONTINUED window, in the same chat, with no follow-up/fixed-trigger/insult event
between them and the outcome. The third decision (10:13:36) is later than the outcome and is not a candidate.
Result: **AMBIGUOUS** (`multiple_eligible_decisions`) — no winner is chosen, which is the designed behaviour.

## Missing Signals (what actually blocked attribution here, and what the audit predicts elsewhere)
Observed on this data: the only reason code is `multiple_eligible_decisions` (1×) — two decisions in 12 h and no signal
to tell which one the message answers. Signals whose absence limits attribution by design (from the 5A audit, not
measured here): reply-completed time / outbound message ids (so "after the reply" cannot be bounded), a `decision_id` on
postback links (every conversion outcome would currently end as UNKNOWN), a structured handoff event, an event id and
time for admin `lost` at capture. With zero conversion outcomes in the data none of these could be quantified.

## False Attribution Risks — what the rules intentionally do NOT attribute
- Anything observed before or exactly at the decision time (PRE_DECISION), even in the same chat.
- Any outcome with several equally eligible decisions (AMBIGUOUS) — never "nearest", "latest" or "highest score".
- Outcomes outside the type's window; outcomes after a follow-up / fixed-trigger / insult-block that intervened.
- Conversions (REGISTRATION, PAYMENT_ATTEMPT, DEPOSIT) by time: window UNKNOWN until derived from real data.
- DROPPED (manual admin label) by time; unsupported types (PAYMENT_SUCCESS/FAILED, HUMAN_HANDOFF, UNKNOWN) at all.
- An explicit but unknown or other-chat `decision_id`: never falls back to a time guess.
Not covered by any rule (inputs lack the signal): a message sent while the previous reply is still being generated or
typed can still be credited to that decision; operator messages and manual mode are invisible.

## Recommendations (architectural observations only)
1. The evaluator, provider and guards work end to end on real data and are write-free; keep it as the way to inspect
   attribution before anything consumes it, and re-run it when conversion postbacks and more chats exist.
2. The 12 h CONTINUED window is a documented system constant (first follow-up delay), but in an active chat it will
   mostly yield AMBIGUOUS until the reply-completed time exists (audit S1); that signal is what would make an interval rule safe.
3. Conversion windows should be derived from observed conversions, which do not exist yet; a `decision_id` carried in the
   partner link (audit S2) would make conversions DIRECT without any window.
4. `SqlReadOnlyProvider` loads whole tables; add range filters before using it on large volumes.
5. Interruption events are read from `ai_activity` by event type; manual-mode toggles would need to be logged as events to
   be usable the same way.

## Limitations
n = 1; single test chat; synthetic-conversation decisions; no conversion outcomes; no ground truth, so correctness of an
attribution cannot be assessed, only rule behaviour and temporal integrity (which are checked and hold).
