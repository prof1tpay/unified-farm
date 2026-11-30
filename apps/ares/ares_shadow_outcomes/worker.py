"""Outcome Capture Worker (shadow): closes the outcome of shadow decisions from OBSERVED production events.

Source of truth: the existing append-only `outcomes` table (ares_outcomes: telegram/postback/production events).
No parallel event system. Attribution reuses the existing deterministic joiner (explicit decision_id, else
nearest preceding decision of the same chat, observed strictly after the decision and inside the window).
Observational only: no causal claim, no counterfactual, never reads message text, never touches production tables.

Lifecycle (shadow_decisions.outcome_status):
  pending   no relevant event yet, window still open
  observed  FIRST observed outcome inside the window (outcome / outcome_timestamp / outcome_ref set)
  expired   window over, outcomes source covered the decision period, no relevant event (outcome stays NULL)
  unknown   window over but the source cannot support "nothing happened" (table unreadable, or capture did
            not demonstrably cover the decision time). Never converted into an outcome.
observed/expired/unknown are terminal and SET-ONCE (store.close_outcome). Re-running is idempotent.

Run: run_once(session_factory) from a loop, or one-shot: python3 -m ares_shadow_outcomes.worker
Dry run: ARES_SHADOW_OUTCOME_DRY_RUN=true -> classify only, no DDL/UPDATE, read-only session on Postgres.
Window: ARES_SHADOW_OUTCOME_WINDOW_SECONDS (default 86400 = the outcome contract default).
"""
import asyncio
import logging
import os
from collections.abc import Mapping
from datetime import datetime, timedelta, timezone

from sqlalchemy import func, select

from ares_outcomes.contracts import DEFAULT_OUTCOME_WINDOW_SECONDS, OutcomeType
from ares_outcomes.joiner import DecisionRef, join_all
from ares_outcomes.repository import _restore
from ares_outcomes.store import outcomes as outcomes_t
from ares_shadow import store

logger = logging.getLogger("ares_shadow")

BATCH = 500
WINDOW_ENV = "ARES_SHADOW_OUTCOME_WINDOW_SECONDS"
INTERVAL_ENV = "ARES_SHADOW_OUTCOME_INTERVAL_SECONDS"
DRY_RUN_ENV = "ARES_SHADOW_OUTCOME_DRY_RUN"
EXAMPLES = 5


def dry_run_enabled() -> bool:
    return os.getenv(DRY_RUN_ENV, "false").strip().lower() in {"1", "true", "yes", "on"}


async def _open_candidates(session_factory, dry_run: bool):
    """Open decisions (no outcome, status NULL/pending). Dry-run is schema-tolerant (a table that was never
    migrated may lack the lifecycle columns) and never issues DDL."""
    t = store.shadow_decisions
    if not dry_run:
        await store.ensure_table(session_factory)
        cols = {c.name for c in t.c}
    else:
        from sqlalchemy import inspect
        async with session_factory() as s:
            conn = await s.connection()
            cols = await conn.run_sync(lambda c: {x["name"] for x in inspect(c).get_columns("shadow_decisions")}
                                       if inspect(c).has_table("shadow_decisions") else set())
        if not {"decision_id", "chat_id", "created_at"} <= cols:
            return None, cols
    conds = []
    if "outcome" in cols:
        conds.append(t.c.outcome.is_(None))
    if "outcome_status" in cols:
        conds.append((t.c.outcome_status.is_(None)) | (t.c.outcome_status == "pending"))
    q = select(t.c.decision_id, t.c.chat_id, t.c.created_at).order_by(t.c.id).limit(BATCH)
    if conds:
        q = q.where(*conds)
    async with session_factory() as s:
        return (await s.execute(q)).all(), cols


def window_seconds() -> int:
    try:
        v = int(float(os.getenv(WINDOW_ENV, "")))
        return v if v > 0 else DEFAULT_OUTCOME_WINDOW_SECONDS
    except ValueError:
        return DEFAULT_OUTCOME_WINDOW_SECONDS


def _aware(ts):
    if isinstance(ts, datetime):
        return ts if ts.tzinfo else ts.replace(tzinfo=timezone.utc)
    return None


async def _touches_before(session_factory, chat_id: int, at: datetime):
    """Messages Valeria sent to this lead up to `at` (read-only count on dialogs). None when it cannot be read: an
    unknown touch count is reported as such, never guessed."""
    try:
        from sqlalchemy import text
        async with session_factory() as s:
            n = (await s.execute(text("SELECT count(*) FROM dialogs WHERE user_id = :u AND role = 'assistant' "
                                      "AND created_at <= :t"), {"u": chat_id, "t": at.astimezone(timezone.utc).replace(tzinfo=None)})).scalar()
        return int(n)
    except Exception:
        return None


async def _record_reward(session_factory, decision_id, status, outcome_type, decision_at, outcome_at, chat_id,
                         amount, now) -> None:
    """Research only: resolve (reward.v1) + store the staged, versioned reward of a just-closed outcome. Set-once; a failure
    here never affects the outcome that was already closed. `unknown` outcomes get no reward (nothing is claimed)."""
    try:
        if status not in ("observed", "expired"):
            return
        from ares_bandit.reward import RewardInput, resolve_v1
        touches = await _touches_before(session_factory, chat_id, outcome_at or now)
        r = resolve_v1(RewardInput(status, outcome_type, decision_at, outcome_at, touches, amount, (), now))
        detail = {**r.to_dict(), "decision_at": decision_at.isoformat(),
                  "outcome_at": outcome_at.isoformat() if outcome_at else None, "amount": amount}
        await store.set_reward(session_factory, decision_id, r.reward, r.reward_version,
                               ";".join(r.flags[:3])[:64] or r.status, detail)
    except Exception:
        logger.exception("SHADOW reward record failed")


async def run_once(session_factory, *, now: datetime | None = None, window: int | None = None,
                   dry_run: bool | None = None) -> dict:
    """One pass. Returns counters. Reads outcomes, writes only shadow_decisions lifecycle columns.
    dry_run (default: env ARES_SHADOW_OUTCOME_DRY_RUN): same classification, ZERO writes (no DDL, no UPDATE)."""
    dry_run = dry_run_enabled() if dry_run is None else dry_run
    now = _aware(now) or datetime.now(timezone.utc)
    window = window or window_seconds()
    delta = timedelta(seconds=window)
    stats = {"pending": 0, "observed": 0, "expired": 0, "unknown": 0, "skipped": 0, "corrupt_outcomes": 0,
             "dry_run": dry_run, "candidates": 0, "would_change": 0, "examples": [], "schema_missing": []}
    t = store.shadow_decisions
    open_rows, cols = await _open_candidates(session_factory, dry_run)
    if open_rows is None:
        stats["schema_missing"] = sorted({"decision_id", "chat_id", "created_at"} - cols) or ["shadow_decisions"]
        return stats
    stats["schema_missing"] = sorted(c.name for c in t.c if c.name not in cols) if dry_run else []
    stats["candidates"] = len(open_rows)
    if not open_rows:
        return stats
    pend = {}
    for did, chat, created in open_rows:
        c = _aware(created)
        if c is None:
            stats["skipped"] += 1
            continue
        pend[did] = (int(chat), c)
    chats = sorted({c for c, _ in pend.values()})
    lo = min(c for _, c in pend.values())
    outs, ctx_rows, source_ok, coverage_from = [], [], True, None
    try:
        async with session_factory() as s:
            coverage_from = _aware((await s.execute(select(func.min(outcomes_t.c.observed_at)))).scalar())
            rows = (await s.execute(select(outcomes_t).where(
                outcomes_t.c.chat_id.in_(chats), outcomes_t.c.observed_at > lo))).mappings().all()
            ctx_rows = (await s.execute(select(t.c.decision_id, t.c.chat_id, t.c.created_at).where(
                t.c.chat_id.in_(chats), t.c.created_at >= lo))).all()
        for r in rows:
            try:
                outs.append(_restore(r))
            except Exception:
                stats["corrupt_outcomes"] += 1
    except Exception as e:                     # outcomes table missing/unreadable: no claim about absence
        source_ok = False
        logger.warning("SHADOW outcome source unreadable: %s", type(e).__name__)
    refs = {did: DecisionRef(did, c, ts) for did, (c, ts) in pend.items()}
    for did, c, created in ctx_rows:           # closed neighbours keep fallback attribution to the NEAREST decision
        ts = _aware(created)
        if did not in refs and ts is not None:
            refs[did] = DecisionRef(did, int(c), ts)
    found = {}
    if source_ok:
        for oset in join_all(refs.values(), outs, outcome_window_seconds=window):
            if oset.decision_id in pend:
                items = [a for a in oset.outcomes if a.outcome.outcome_type != OutcomeType.UNKNOWN]
                if items:
                    found[oset.decision_id] = items[0]      # joiner order: observed_at, type, id -> first observed
    async def apply(did, status, **kw):
        """Real mode: set-once write. Dry-run: count only (the write is never issued)."""
        stats["would_change"] += 1
        if len(stats["examples"]) < EXAMPLES:
            stats["examples"].append({"decision_id": did, "status": status, "outcome": kw.get("outcome"),
                                      "attribution": kw.get("attribution"),
                                      "age_hours": round((now - pend[did][1]).total_seconds() / 3600, 1)})
        if dry_run:
            stats[status] += 1
            return
        ok = await store.close_outcome(session_factory, did, status, kw.get("outcome"), kw.get("ts"),
                                       kw.get("ref"), kw.get("attribution"), now)
        stats[status if ok else "skipped"] += 1
        if not ok:
            stats["would_change"] -= 1
        else:
            await _record_reward(session_factory, did, status, kw.get("outcome"), pend[did][1], kw.get("ts"),
                                 pend[did][0], kw.get("amount"), now)

    for did, (chat, created) in pend.items():
        if did in found:
            a = found[did]
            val = a.outcome.value
            amt = val.get("amount") if isinstance(val, Mapping) else None
            await apply(did, "observed", outcome=a.outcome.outcome_type.value, ts=a.outcome.observed_at,
                        ref=a.outcome.outcome_id, attribution=a.attribution, amount=amt)
        elif now <= created + delta:
            stats["pending"] += 1                  # nothing to write: NULL status already means open
        elif source_ok and coverage_from is not None and coverage_from <= created:
            await apply(did, "expired")
        else:
            await apply(did, "unknown")
    return stats


async def _learning_pass(session_factory) -> None:
    """Optional, flag-gated (ARES_DIALOGUE_LEARNING_SHADOW_ENABLED): one idempotent offline learning pass after the outcomes
    were closed. Applies nothing; a failure is logged and ignored."""
    try:
        from ares_learning.contract import learning_enabled
        if learning_enabled():
            from ares_learning.learner import run_once as learn
            logger.info("SHADOW learning pass: %s", await learn(session_factory))
    except Exception:
        logger.exception("SHADOW learning pass failed")


async def worker_loop(session_factory, interval_seconds: int | None = None) -> None:
    """Never raises; an exception in one pass is logged and the loop continues."""
    interval = interval_seconds or int(os.getenv(INTERVAL_ENV, "300") or 300)
    while True:
        try:
            st = await run_once(session_factory)
            if not st.get("dry_run"):
                await _learning_pass(session_factory)
            if st["observed"] or st["expired"] or st["unknown"]:
                logger.info("SHADOW outcome worker: %s", st)
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("SHADOW outcome worker pass failed")
        await asyncio.sleep(interval)


async def _main() -> None:
    from dotenv import load_dotenv
    from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
    from sqlalchemy.pool import NullPool
    load_dotenv(os.path.join(os.path.dirname(__file__), "..", ".env"))
    kw = {}
    if dry_run_enabled() and "asyncpg" in os.environ["DATABASE_URL"]:
        kw["connect_args"] = {"server_settings": {"default_transaction_read_only": "on"}}   # belt and braces
    engine = create_async_engine(os.environ["DATABASE_URL"], poolclass=NullPool, **kw)
    try:
        sf = async_sessionmaker(engine, expire_on_commit=False)
        st = await run_once(sf)                                                       # honours DRY_RUN env
        print(st)
        if not st.get("dry_run"):
            await _learning_pass(sf)
    finally:
        await engine.dispose()


if __name__ == "__main__":
    asyncio.run(_main())
