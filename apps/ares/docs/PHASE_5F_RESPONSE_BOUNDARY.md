# Phase 5F — Response Boundary Ledger

Status: implemented, **not activated** (flag off, table not migrated, service not restarted). Attribution (`ares_attribution`)
is untouched: no rule, window or category changed.

## Why a boundary is needed
```
Decision created (ledger)  ──►  type_with_delay (8–60 s by day, 60–600 s at night; 45 s for long text)
                           ──►  send part 1 ──(7 s gap)──► send part 2 …    ◄── ACTUAL TELEGRAM SEND
```
`Decision.created_at` is recorded *before* the reply is typed and sent, so it can precede the real send by seconds to
minutes. Attribution v1 (audit 5A R1/R2) therefore cannot tell whether a user message came after the user saw the reply,
and every attributed result carries `reply_boundary_unavailable`. The Response Boundary is the missing observed fact:
**the instant a reply part was actually sent**. It is an observation, never causal evidence.

## Where it arises
`send_humanized` (`main.py`), directly after `await event.reply(part)` returns successfully — never at decision
creation, never before the send. A reply may be several Telegram messages; each sent part gets its own record
(`metadata.part_index` / `parts_total`). The reply is complete when the last part (`part_index == parts_total-1`) is SENT.

## Record (`response_boundary.v1`, `ares_response_boundary/contract.py`)
`response_boundary_id, decision_id, chat_id, telegram_message_id, sent_at, status, contract_version, metadata`.
Immutable, strict `to_dict/from_dict`, deterministic id (`rb_` + hash): SENT = chat + Telegram message id; FAILED = chat,
decision, part, observation time. No random ids.

## SENT vs FAILED
- **SENT**: the Telegram call returned; `telegram_message_id` is the real id from the returned message (int > 0; without
  one nothing is recorded). The only status that is a response boundary (`is_boundary`).
- **FAILED**: the send raised (production's own error handling is unchanged and still continues with the next part).
  `telegram_message_id` is None (nothing was sent), `sent_at` then means "when the failure was observed". **Never a boundary**;
  Attribution must ignore it. Recorded for completeness; its timestamp is taken in the failure branch of the send path.
  Deviation from the brief: because a failed send has no message id, `telegram_message_id` is nullable (NULL only for FAILED,
  enforced by the contract) instead of NOT NULL.

## decision_id semantics
Whatever the send path was given: only the LLM-reply branch passes the Production Decision Ledger id
(`send_humanized(..., decision_id=_decision_id)`). Every other call site (e.g. the injection reply) passes nothing →
`decision_id = None`, `metadata.linkage = "unlinked"`. Nothing is looked up by chat, nothing is guessed, no decision is
created. Several records share one decision_id (one per part), so `get_by_decision_id` returns a tuple ordered by time.

## Timestamp semantics
`sent_at` = the instant read in the send path synchronously after the awaited send returned (`capture.py`; injectable
clock; the only clock read in the package). It is the same bot clock as `Decision.created_at`, so the two are directly
comparable. The Telegram message's own `date` (whole seconds) is kept in `metadata.telegram_date` for cross-checks but is
**not** used as `sent_at`: the repository's existing code never uses the date of an *outgoing* message, so its semantics
are not confirmed. `metadata.timestamp_source = "send_path_clock"` states this. Neither decision time nor processing start is
ever used; contract, recorder, repository, store and migration contain no clock call (AST-tested).

## Persistence (`response_boundaries`)
Columns as the brief, `telegram_message_id` nullable for FAILED. Indexes `(decision_id)` (not unique) and
`(chat_id, sent_at)`; no foreign keys; no server default on `sent_at`. Append-only: repository has only
`save / get_by_id / get_by_decision_id / exists`; identical re-save → False; same id with different content →
`BoundaryConflict`; unreadable or inconsistent row → `BoundaryCorrupt` (the id hashes chat / message id / decision / part /
status, so most out-of-band edits are caught). PostgreSQL trigger rejects UPDATE (no DELETE trigger, like `outcomes` and
`decision_evidence`). Migration: `python -m ares_response_boundary.migrate` (dry-run), `--apply`, `--rollback --apply`.
Never run implicitly.

## Failure behaviour and flag
`ARES_RESPONSE_BOUNDARY_ENABLED` (default false): when off, every hook is an immediate no-op (no clock read). When on,
capture is non-blocking (background task), never raises into the send path, logs minimal text, has a circuit breaker, and a
persistence/DB/missing-table error cannot stop or change a message to the user (tested through the real `send_humanized` body).

## Production integration point (diff in `main.py`)
1 try/except import (own flag, fallback no-ops); `send_humanized` gets an optional `decision_id=None`; `_sent_msg = await
event.reply(part)` plus two hook calls (`_ares_boundary_failed` in the `except`, `_ares_boundary_sent` when a message came back);
the LLM-reply call site passes `decision_id=_decision_id`. No other behaviour changed.

## Known limitations
- Only the `send_humanized` path is covered. Follow-ups (`client.send_message` / `send_file` in the follow-up worker),
  fixed media sends, voice and other direct sends are not recorded.
- Fire-and-forget: a process stop between a send and its background write loses that record.
- `sent_at` is the bot's clock just after the API returned, not Telegram's server delivery time; the gap is the API round trip.
- A multi-part reply has one record per part; consumers decide whether "complete" means the first or the last part.
- Unlinked records cannot be tied to a decision; they are still useful as "a bot message was sent at T" (e.g. interruptions).
- Nothing here is wired into Attribution; using the boundary (e.g. `reply_completed_at`) is a separate, future phase.
