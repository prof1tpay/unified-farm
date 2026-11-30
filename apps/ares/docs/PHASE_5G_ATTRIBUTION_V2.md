# Phase 5G — Attribution v2 (response-boundary based)

Code: `ares_attribution/rules_v2.py`, contract extension in `ares_attribution/contract.py` (`attribution.v2`). v1 (`rules.py`,
`attribution.v1`) is unchanged and still tested; v1 results are byte-identical to before.

## What changed and why
v1 started the temporal window at `decision.created_at`, which precedes the actual Telegram send by seconds to minutes (typing delay,
7 s gaps). v2 starts it at the **SENT response boundary** (phase 5F):

```
Decision -> SENT response boundary (last sent part) -> attribution window -> Outcome
```

## Rules (temporal; DIRECT is the v1 rule set with result version v2)
1. A boundary counts for a decision only if: `status == SENT`, `is_boundary`, same chat, linked to THAT `decision_id`, and
   `sent_at > decision.created_at`. FAILED boundaries are never used. Unlinked boundaries are never matched by guessing.
   Invalid SENT boundaries (not after the decision / other chat) are ignored and counted as integrity violations by the evaluator.
2. A decision's boundary = its **latest** valid SENT part (the user has seen the whole reply only then). `metadata.reply_complete`
   says whether all announced parts were SENT; a partial reply is attributed but flagged.
3. Candidates: same chat, decision strictly before the outcome. None before -> `PRE_DECISION`; none in chat -> `NOT_ATTRIBUTED`.
4. **No SENT boundary -> temporal attribution unavailable.** A candidate decision without a valid boundary whose `created_at` is within
   the window of the outcome can neither be a candidate nor be ruled out, so the result is `UNKNOWN / no_sent_response_boundary`.
   There is **no fallback to `decision.created_at`**.
5. Boundary-verified decisions: outcome must be strictly after the boundary (else `INELIGIBLE / before_reply_completed`) and within the
   window measured from the boundary (upper bound inclusive).
6. Interruptions (follow-up / fixed trigger / insult block in the same chat) strictly between boundary and outcome remove a decision
   (all removed -> `NOT_ATTRIBUTED / decision_interrupted`).
7. Exactly one candidate -> `ATTRIBUTED / TEMPORAL / LOW`; more than one -> `AMBIGUOUS` with sorted candidate ids. Never latest, nearest
   or score.
Windows per outcome type are unchanged (CONTINUED 12 h; registration / payment attempt / deposit UNKNOWN; DROPPED direct-only).

## Contract
`attribution.v2` adds one reason, `no_sent_response_boundary` (UNKNOWN). Ids, reasons and invariants are version-bound: a v2 result
cannot be read back as v1. Attributed v2 results carry `response_boundary_ids`, `boundary_sent_at`, `elapsed_since_boundary_seconds`,
`reply_complete`, `window_start: response_boundary`.

## Known limitations
- Decisions made before boundary capture existed have no boundary: outcomes near them are UNKNOWN (honest, not fixable retroactively).
- The "cannot be ruled out" check for boundary-less decisions uses `outcome - created_at <= window` (a boundary can only be later).
- Explicit-`decision_id` outcomes do not need a boundary (v1 rule); none exists in production today.
