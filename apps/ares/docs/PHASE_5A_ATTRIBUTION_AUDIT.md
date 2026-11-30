# Phase 5A — Attribution Audit (read-only)

Status: audit only. No code, schema, flag, hook or production behaviour was changed. No attribution is implemented.
Date of audit: 2026-10-02. Scope: what ARES can *really* link between pre-decision context, decisions and
post-decision outcomes, using the events production actually emits today.

## 0. Evidence base and limits

Verified by reading code (targeted greps/reads in `main.py`, `ares_decisions/`, `ares_evidence/`, `ares_outcomes/`) and by
read-only SELECTs on the production DB.

Production data today is almost empty, so this audit is **structural, not statistical**:

| Table | Rows | Note |
|---|---|---|
| users | 4 | stages: new ×2, visited ×2; no `lost`, no manual_mode, no attribution_click_id |
| postback_events | 2 | both `visit` (Aug 2026); **no** deposit_attempt / deposit_success / register_complete ever seen |
| funnel_events | 0 | no stage change has ever been logged |
| production_decisions / decision_evidence / outcomes | 3 / 2 / 1 | only smoke tests |

Consequences: every statement about conversion lag, burst behaviour or window size below is a *risk derived from the code*,
not a measurement. Observed timings (2 samples): inbound message → decision ≈ 7–8 s; decision → assistant dialog row ≈ 8–11 s.

### Clock domains (four, not one)
1. Telegram server time — `event.message.date`, second precision (used for CONTINUED).
2. Bot host clock — `ProductionDecision.created_at` (recorder, microsecond), `datetime.now()` fields in `main.py`.
3. Postgres `now()` — `server_default` columns (`funnel_events.created_at`, `dialogs.created_at`, `postback_events.created_at`, `ai_activity.created_at`). In PG `now()` is the **transaction start** time, not the flush/commit time.
4. Partner clock — postback `timestamp` (UNIX seconds, accepted if within ±300 s of the bot clock).

### Timeline of one reply (what exists on it)
```
Telegram msg M (date, 1s)  ──► [capture hook: CONTINUED, before the per-user lock]
        │   wait for per-user lock (serialises messages of one chat)
        ▼   build state, LLM call
Decision D.created_at (ledger, pre-send)  ◄── Decision Evidence snapshot, Client State snapshot (pre)
        │   send_humanized: typing, 7 s gap between parts, 45 s delay for long replies
        ▼
reply sent  (NOT recorded: no sent_at, no outbound message ids)  ──► assistant `dialogs` row (created_at, unlinked)
        ▼
Shadow analysis (post-response, shares decision_id)
```
The decision timestamp is **before** the reply is sent and the sent time is **not stored** anywhere linkable.

## 1. Event Inventory

Timestamp quality: HIGH = event time from the source, reliable ordering; MED = server time but not event time or coarse;
LOW = overwritten / not an event time; NONE = no timestamp.

| Event | Source | Timestamp (quality) | IDs present | Pre/Post | Current link | Class |
|---|---|---|---|---|---|---|
| Inbound Telegram message | Telethon `NewMessage` | `message.date`, 1 s, Telegram clock (HIGH) | chat_id (=sender id), message_id | **Pre** of its own decision; **post** of earlier decisions | Ledger `message_id` ties M→its own D (direct); as CONTINUED outcome: none (decision_id NULL) | A for M→own D (pre-context); B as outcome |
| Production Decision (ledger) | `ares_decisions.recorder`, LLM-reply path only | `created_at`, bot clock, µs, **before send** (HIGH for "decided at") | decision_id, chat_id, message_id | the reference point | — | reference |
| Decision Evidence snapshot | `ares_evidence.capture` | evidence ≤ decision time (enforced) | decision_id (PK link) | Pre | decision_id | A (pre-context) |
| Client State snapshot | embedded in ledger record | = decision time, no own event time | decision_id (via ledger) | Pre | via ledger | A (pre-context) |
| Shadow decision | `ares_shadow` hook after send | server `created_at` (MED) | decision_id (reused), chat_id, message_id | Post-response **analytics**, not an outcome | decision_id | A, but excluded from evidence by design |
| Bot reply actually sent | `send_humanized` | **not recorded**; closest proxy: assistant `dialogs.created_at` (PG tx time, MED) | none linking to decision | Post | none | D (sent_at / outbound ids unavailable) |
| Follow-up message FU1–FU3 | `followup_worker`, `client.send_message` | `ai_activity.created_at` (`followup_sent`, MED); `followup_state.last_followup_at` (overwritten, LOW) | user_id | Post of earlier decisions; **not a ledger decision** | none | C (intervening action) |
| fixed_trigger / insult_block / injection / a3 replies | `on_message` branches | `ai_activity.created_at` (MED); injection reply: none | user_id | Not in ledger (ledger = LLM path only) | none | C (intervening actions) |
| Postback `register_complete` | partner webhook `/api/postback` | partner `timestamp` int s (±300 s checked) **and** server receipt `postback_events.created_at` | user_id (=Telegram id), event_id; **no decision_id**; payload free text | Post if after D | Outcome adapter (REGISTRATION), decision_id NULL | B |
| Postback `deposit_attempt` | same | same | same | Post | adapter → PAYMENT_ATTEMPT | B |
| Postback `deposit_success` | same | same | same | Post | adapter → DEPOSIT | B |
| Postback `visit`, `register_start`, `card_added`, `withdraw_*`, `reject` | same | same | same | Post | adapter skips (no outcome type / ambiguous) | C |
| Funnel event (stage change) | `set_user_stage` → `funnel_events` | `created_at` = PG `now()` (tx start) — **not** the partner event time (MED) | user_id, row id; no decision_id | Post | adapter: only `lost` (admin) → DROPPED, **not captured in production** (id/created_at assigned by DB at commit) | C (`lost`), D (capture) |
| `User.stage`, `last_event_at`, `last_message_at` | `users` row | overwritten each time (LOW) | user id | — | none | D (no history) |
| Manual / human mode switch | admin `PATCH /api/clients/{id}` sets `manual_mode` (only writer) | **none** (no event, no FunnelEvent, no audit of the toggle's time as an Outcome) | user id | — | none | D |
| Operator's own messages | same Telegram account; `NewMessage(incoming=True)` handler never sees outgoing | none | — | — | none | D |
| Ad click bound to user | `AttributionClick` / `/api/attribution/bind` | click row time | click_id, user_id | **Pre-conversation** traffic source | `User.attribution_click_id` | C for decisions (marketing correlation, not decision correlation) |
| CONTINUED outcome | capture hook in `on_message` (before the user lock) | Telegram `date` (HIGH, 1 s) | chat_id, message_id | see §3 | decision_id NULL → temporal fallback | B (noisy) |

Classes: **A** direct (true decision_id / unambiguous correlation id), **B** temporal only (chat + time), **C** observational only,
**D** unavailable (useful in the business process, but no timestamp/correlation emitted today).

## 2. Attribution Matrix

| Outcome | Direct | Temporal | Observational | Unavailable |
|---|---|---|---|---|
| CONTINUED | no (Telegram `reply_to` could be direct, but outbound message ids are not stored) | yes, **noisy** (§3 R1–R3) | yes | `reply_sent_at` needed for a clean boundary |
| REGISTRATION (`register_complete`) | no (postback has no decision_id) | weak: lag between reply and registration is unbounded | yes | — |
| PAYMENT_ATTEMPT (`deposit_attempt`) | no | weak (lag) | yes | — |
| PAYMENT_SUCCESS | — | — | — | **no such event** exists anywhere |
| PAYMENT_FAILED | — | — | — | **no such event** (`reject` is ambiguous) |
| DEPOSIT (`deposit_success`) | no | weak (lag; nearest decision is rarely the influential one) | yes | — |
| DROPPED | no | no (manual label, no event time; not captured) | `lost` via admin only | implicit drop (silence) has **no event**; defining it would be invention |
| HUMAN_HANDOFF | — | — | — | **no event, no timestamp**; operator messages invisible |
| UNKNOWN | — | — | — | — |

## 3. Temporal Risks (wrong-attribution scenarios)

- **R1 — in-flight / burst messages.** `on_message` serialises per chat with a lock, but the CONTINUED hook runs *before* the lock. A user message M2 that arrives while reply 1 is still being generated or typed has `date > D1.created_at` (decision is pre-send) and is attached by the joiner to D1, although the user has not seen reply 1. Window: LLM time + 7 s gaps + up to 45 s long-reply delay.
- **R2 — pre-reply window.** `decision.created_at` is not "reply delivered". Any outcome in `[D.created_at, reply_sent]` is not a reaction to D. The joiner's lower bound is `created_at`; `sent_at` is not stored.
- **R3 — non-ledger actions.** The ledger records only the LLM-reply path. Follow-ups, fixed-trigger replies, insult/injection replies and operator messages are real actions in the same chat. A user reaction to them is attached to the nearest *ledger* decision, possibly hours old.
- **R4 — conversion lag vs window.** The default window is 24 h. Registration/deposit usually lag a conversation (the user leaves for the partner site). Real conversions after >24 h are unattributed; those inside the window attach to the *last* decision, which may be a trivial reply rather than the one that mattered. Observational at best; reading it as influence would be wrong.
- **R5 — partner clock.** Postback `timestamp` is accepted within ±300 s of the bot clock and has 1 s resolution. Near a decision boundary the order D vs outcome can be wrong by up to 5 min. The server receipt time (`postback_events.created_at`) exists but the capture hook passes the partner timestamp.
- **R6 — single attachment.** Nearest-preceding gives each outcome exactly one decision. Earlier decisions in the same journey get nothing (no multi-touch). Correct for "not double counting", misleading if read as "the decision that caused it".
- **R7 — 1 s Telegram resolution vs µs decision time.** An inbound message within the same second as a decision can be misordered. Practically rare (decisions come ≥7 s after the message) but real.
- **R8 — manual mode and unrecorded periods.** In manual mode the bot saves the message and returns; CONTINUED is still captured, no decision exists. Outcomes from such a period attach to the last decision before it. The same holds before the ledger was enabled and for blocked/disabled-bot cases (CONTINUED is captured, no decision follows).
- **R9 — four clocks.** Telegram, bot host, PG tx-start, partner. Comparing across domains assumes NTP-level agreement; PG `now()` is transaction start (e.g. a funnel event written at commit carries the earlier tx-start time).
- **R10 — identity assumption.** chat_id = Telegram sender id = `users.id` = postback `user_id`. True in code; it depends on the partner sending the Telegram id back unchanged.
- **R11 — incomplete decision list.** The joiner chooses the nearest decision among those it is given. If the caller omits decisions (e.g. a partial date range), the "nearest" is silently wrong.
- **R12 — messages without text can still be CONTINUED.** The hook fires after dedup but before text extraction; media/voice messages create CONTINUED even when no decision follows.

## 4. Current OutcomeJoiner Audit (nothing changed)

**Correct as implemented**
- Strict `observed_at > created_at` (equal is not an outcome); window upper bound inclusive; the window is an explicit argument with a contract-level default.
- Explicit `decision_id` is never replaced by a heuristic, and is checked for chat and time.
- Fallback attaches to one decision only (nearest preceding in the same chat), marked `temporal_chat_fallback`; confidence untouched; no causal vocabulary; deterministic; dedup by full content.
- Pure: no DB, no clock, no network.

**Limited**
- The explicit path is **unusable today**: no real source event carries a decision_id (postback has none; Telegram has none).
- One global window. No per-type semantics (24 h is too long for CONTINUED, too short for deposits).
- Knows nothing about `reply_sent_at`, in-flight messages, intervening non-ledger actions, manual mode or the time-source quality.
- Can link: CONTINUED after a *completed* reply; postbacks (`deposit_attempt`, `deposit_success`, `register_complete`) within 24 h of the last ledger decision.
- Cannot link: anything with no decision in the window; outcomes from before the ledger existed; PAYMENT_SUCCESS/FAILED, HUMAN_HANDOFF and implicit DROPPED (no events); DROPPED from admin labels (not captured).

**Potentially dangerous (if its output is over-read)**
- R1/R2 contamination of CONTINUED; R3 stale-decision attachment; R5 skew at boundaries; R11 silent wrong "nearest" with partial input.
- Too strict: >24 h conversions are dropped. Too broad: every chat message after a decision looks like a continuation, including burst messages.
- The `temporal_chat_fallback` label is honest, but downstream consumers must treat it as *observed after*, never as *caused by*.

## 5. Missing Correlation Signals (minimal)

| # | Signal | Why | Exists today? |
|---|---|---|---|
| S1 | `reply_sent_at` and outbound Telegram message ids per decision | defines the true "after reply" boundary (R1/R2); enables Telegram `reply_to` as a direct link | **no** (decision is pre-send; send path stores nothing) |
| S2 | A correlation token travelling with the partner link (e.g. a sub-id carrying decision/message id) | the only way a postback can become DIRECT | **unknown**: no link-generation code was found in `main.py`; links may be written by the LLM/templates or by a human. Needs an owner answer |
| S3 | Server receipt time chosen deliberately next to partner time for postbacks | R5 | **yes** (`postback_events.created_at`), not used by the capture hook |
| S4 | Structured, timestamped handoff event (manual_mode toggle) and visibility of operator messages | HUMAN_HANDOFF, R3/R8 | **no** |
| S5 | Event row id + event time available at capture time for funnel events | capture of DROPPED | **no** (assigned by DB at commit) |
| S6 | Markers of intervening non-ledger actions | R3 | **partly**: `ai_activity` has `followup_sent`, `fixed_trigger`, `insult_block` with `created_at` and `user_id`; injection/operator/manual-mode are not logged |
| S7 | Partner events for payment success/failed | PAYMENT_SUCCESS/FAILED | **no** (not in `ALLOWED_EVENTS`) |

Not a signal and not to be invented: a definition of "dropped by silence".

## 6. Minimal Future Attribution v1 (rules only, no code)

1. **Direct first.** An explicit decision_id/correlation token (S1/S2) wins, is validated for chat and time, and never falls back.
2. **Bounded temporal, not "nearest".** An outcome may attach by time only to the decision whose *interval* contains it. Interval start = reply delivered (proxy until S1 exists: the decision's assistant `dialogs` row time, labelled *proxy*); interval end = the earliest of: next decision in the chat, next intervening action (follow-up, fixed trigger, manual mode, operator message where known), window end.
3. **CONTINUED = first user message after the reply** at most one per decision, not every message.
4. **Time source declared per outcome**; for postbacks prefer server receipt for ordering, record partner time as metadata; mark low quality when they disagree (threshold chosen from real data later, not now).
5. **Levels of confidence in the link, never causal:** `direct` / `temporal_bounded` / `temporal_loose` / `unattributed`. `unattributed` is a first-class result.
6. **No attachment without a bounds check**, and no attachment when the decision list for the chat/interval is known to be incomplete.
7. **Windows per outcome type only after real conversion data exists**; until then keep the single contract default.
8. **Audit-only first:** report how many outcomes fall in each level before anything consumes attribution.

## 7. Do Not Build Yet

LLM-based attribution or reading message text to guess a reaction; scoring/weighting of decisions; multi-touch credit
sharing; causal claims, uplift, incrementality; bandit/automatic policy; any change to production decisions or replies;
inventing events that production does not emit (payment success/failed, handoff, implicit drop); changing the joiner,
contracts, capture, adapters or schema before the owner answers the open questions below.

## Open questions for the owner
1. How are partner links produced (code, template, LLM text, manual)? Can a token carrying decision/message id be added to them?
2. What does the partner's postback `timestamp` mean (click, event, send time) and how large is its observed skew?
3. Does the partner have payment success/failure events, and could they be added to `ALLOWED_EVENTS`?
4. How does the operator take over (admin toggle only, or also by writing from the account), and should the toggle be logged?
