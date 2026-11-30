# Phase 5I — ΔState

Code: `ares_state_delta/` (`contract.py`, `compute.py`). Pure: no DB, no clock, no network, no LLM.

## Contract `state_delta.v1`
`StateSnapshot`: stage, intent, sentiment, region, messages (= messages_count) + optional `observed_at`. `from_client_state` applies the
same "no information" rules as the Evidence adapter: intent `unknown` (empty text) -> None and the default sentiment with it, region
`?`/`??` -> None, blank stage -> None.
Per field: `UNCHANGED` (both known, equal) / `CHANGED` (both known, different) / `UNKNOWN` (**either** side unknown).
**missing before + existing after = UNKNOWN**, never UNCHANGED. Statuses are derived, not supplied (a forged status fails validation).
`delta_id` is a deterministic content hash; the delta is immutable; snapshots are copied, so later mutation of the source cannot change it;
the "after" state must be observed strictly later than the "before" state.

## Pairing (`pair_consecutive_decisions`)
before = state embedded in decision D_n, after = state embedded in the next decision D_{n+1} of the same chat, only when D_n's reply is
known SENT (response boundary) and D_{n+1} was created strictly after it. Otherwise the pair is skipped with a reason
(`no_sent_response_boundary`, `next_decision_before_reply_completed`). Deterministic order; input order does not matter.

## Limitations
The "after" state is the state known when the next decision was made (not a continuously sampled state). Not persisted, not wired.
