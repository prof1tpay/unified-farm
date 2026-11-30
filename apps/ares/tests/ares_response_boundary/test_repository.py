import asyncio
import json
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

from sqlalchemy import inspect, text
from sqlalchemy.dialects import postgresql
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

from ares_response_boundary import migrate, store
from ares_response_boundary.recorder import build_failed, build_sent
from ares_response_boundary.repository import (BoundaryConflict, BoundaryCorrupt, BoundaryStoreError,
                                               ResponseBoundaryRepository)

ROOT = Path(__file__).resolve().parents[2]
T0 = datetime(2026, 10, 2, 12, 0, tzinfo=timezone.utc)


def sent(mid=900, did="pd_1", at=T0, chat=5, idx=0, total=2, **kw):
    return build_sent(chat_id=chat, telegram_message_id=mid, sent_at=at, decision_id=did, part_index=idx,
                      parts_total=total, timestamp_source="send_path_clock", **kw)


class Base(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.engine = create_async_engine("sqlite+aiosqlite://", poolclass=StaticPool)
        await migrate.ensure_schema(self.engine)
        self.sf = async_sessionmaker(self.engine, expire_on_commit=False)
        self.repo = ResponseBoundaryRepository(self.sf)

    async def asyncTearDown(self):
        await self.engine.dispose()

    async def raw(self, sql, **p):
        async with self.sf() as s:
            await s.execute(text(sql), p)
            await s.commit()

    async def scalar(self, sql):
        async with self.sf() as s:
            return (await s.execute(text(sql))).scalar()


class MigrationTests(Base):
    async def test_schema_and_sql(self):
        async with self.engine.connect() as c:
            def look(sc):
                i = inspect(sc)
                return ({x["name"]: x for x in i.get_columns("response_boundaries")},
                        i.get_pk_constraint("response_boundaries"),
                        {x["name"]: x for x in i.get_indexes("response_boundaries")},
                        i.get_foreign_keys("response_boundaries"))
            cols, pk, idx, fks = await c.run_sync(look)
        self.assertEqual(set(cols), {"response_boundary_id", "decision_id", "chat_id", "telegram_message_id", "sent_at",
                                     "status", "contract_version", "metadata"})
        self.assertEqual(pk["constrained_columns"], ["response_boundary_id"])
        self.assertTrue(cols["decision_id"]["nullable"])
        self.assertTrue(cols["telegram_message_id"]["nullable"])          # NULL only for FAILED (contract-enforced)
        for n in ("chat_id", "sent_at", "status", "contract_version", "metadata"):
            self.assertFalse(cols[n]["nullable"], n)
        self.assertEqual((idx["ix_rb_decision_id"]["column_names"], idx["ix_rb_chat_sent"]["column_names"]),
                         (["decision_id"], ["chat_id", "sent_at"]))
        self.assertFalse(idx["ix_rb_decision_id"]["unique"])
        self.assertEqual(fks, [])
        self.assertIsNone(store.response_boundaries.c.sent_at.server_default)   # sent_at is never INSERT time
        pg = postgresql.dialect()
        sql = " ".join(migrate.plan(pg))
        self.assertIn("CREATE TABLE IF NOT EXISTS response_boundaries", sql)
        self.assertIn("JSONB", sql)
        self.assertIn("BEFORE UPDATE ON response_boundaries", sql)
        self.assertIn("RAISE EXCEPTION 'response_boundaries is immutable'", sql)
        self.assertNotIn("UNIQUE", sql)
        self.assertNotRegex(" ".join(migrate.plan(pg) + migrate.rollback_plan(pg)).upper(),
                            r"ALTER TABLE|OUTCOMES|DECISION_EVIDENCE|PRODUCTION_DECISIONS|PARTNER_PROGRAMS|DROP TABLE IF EXISTS (?!RESPONSE_BOUNDARIES)")
        self.assertEqual(migrate.plan(pg), migrate.plan(pg))
        self.assertEqual(set(store.metadata.tables), {"response_boundaries"})

    async def test_idempotent_apply_and_rollback(self):
        await migrate.ensure_schema(self.engine)
        await self.repo.save(sent())
        await migrate.rollback_schema(self.engine)
        self.assertEqual(await self.scalar("SELECT count(*) FROM sqlite_master WHERE name='response_boundaries'"), 0)

    async def test_no_table_without_migration(self):
        eng = create_async_engine("sqlite+aiosqlite://", poolclass=StaticPool)
        repo = ResponseBoundaryRepository(async_sessionmaker(eng, expire_on_commit=False))
        with self.assertRaises(Exception):
            await repo.exists("x")
        await eng.dispose()


class RepositoryTests(Base):
    async def test_insert_get_exists(self):
        b = sent(telegram_date=T0 - timedelta(seconds=1))
        self.assertFalse(await self.repo.exists(b.response_boundary_id))
        self.assertIsNone(await self.repo.get_by_id(b.response_boundary_id))
        self.assertTrue(await self.repo.save(b))
        self.assertTrue(await self.repo.exists(b.response_boundary_id))
        got = await self.repo.get_by_id(b.response_boundary_id)
        self.assertEqual(got, b)
        self.assertEqual((got.sent_at, got.telegram_message_id, got.decision_id), (T0, 900, "pd_1"))
        self.assertEqual(got.to_dict(), b.to_dict())

    async def test_failed_and_unlinked_round_trip(self):
        f = build_failed(chat_id=5, failed_at=T0, decision_id=None, part_index=0, parts_total=1, timestamp_source="s")
        u = sent(mid=901, did=None)
        for b in (f, u):
            await self.repo.save(b)
            self.assertEqual(await self.repo.get_by_id(b.response_boundary_id), b)
        self.assertIsNone((await self.repo.get_by_id(f.response_boundary_id)).telegram_message_id)
        self.assertFalse((await self.repo.get_by_id(f.response_boundary_id)).is_boundary)

    async def test_duplicate_identical_and_conflicting(self):
        self.assertTrue(await self.repo.save(sent()))
        self.assertFalse(await self.repo.save(sent()))
        self.assertEqual(await self.scalar("SELECT count(*) FROM response_boundaries"), 1)
        for other in (sent(at=T0 + timedelta(seconds=1)), sent(did="pd_other"), sent(did=None), sent(idx=1),
                      sent(telegram_date=T0)):
            with self.assertRaises(BoundaryConflict):
                await self.repo.save(other)
        self.assertEqual(await self.repo.get_by_id(sent().response_boundary_id), sent())     # nothing overwritten

    async def test_decision_lookup_returns_all_parts_ordered(self):
        for i, mid in ((2, 903), (0, 901), (1, 902)):
            await self.repo.save(sent(mid=mid, idx=i, total=3, at=T0 + timedelta(seconds=7 * i)))
        await self.repo.save(sent(mid=950, did="pd_other", total=1, idx=0))
        await self.repo.save(sent(mid=960, did=None, total=1, idx=0))
        got = await self.repo.get_by_decision_id("pd_1")
        self.assertEqual([b.telegram_message_id for b in got], [901, 902, 903])
        self.assertEqual(await self.repo.get_by_decision_id("pd_none"), ())
        self.assertEqual(await self.repo.get_by_decision_id("pd_other") and 1, 1)
        for b in got:
            self.assertEqual(b.decision_id, "pd_1")

    async def test_concurrent_and_rollback(self):
        res = await asyncio.gather(*[self.repo.save(sent()) for _ in range(8)])
        self.assertEqual(sorted(res), [False] * 7 + [True])
        with mock.patch.object(AsyncSession, "commit", side_effect=RuntimeError("boom")):
            with self.assertRaises(RuntimeError):
                await self.repo.save(sent(mid=777))
        self.assertFalse(await self.repo.exists(sent(mid=777).response_boundary_id))
        self.assertTrue(await self.repo.save(sent(mid=777)))

    async def test_invalid_save_input(self):
        for bad in (None, sent().to_dict(), "x"):
            with self.assertRaises(TypeError):
                await self.repo.save(bad)

    async def test_corrupted_and_mismatching_rows_rejected(self):
        b = sent()
        rid = b.response_boundary_id
        for setter in ("contract_version='response_boundary.v9'", "status='MAYBE'", "decision_id='bad'",
                       "chat_id=6", "telegram_message_id=901", "telegram_message_id=NULL",
                       "metadata='not json'", "metadata='[1]'",
                       "metadata='{\"linkage\": \"unlinked\", \"timestamp_source\": \"x\"}'", "status='FAILED'"):
            await self.raw("DELETE FROM response_boundaries")
            await self.repo.save(b)
            try:
                await self.raw(f"UPDATE response_boundaries SET {setter}")
            except Exception:
                continue
            with self.assertRaises(BoundaryCorrupt, msg=setter):          # id is a content hash: row/contract mismatch is caught
                await self.repo.get_by_id(rid)
        # documented limit: a schema-valid edit of a field that is not part of the id (sent_at) cannot be detected;
        # immutability rests on the PostgreSQL UPDATE trigger (same as outcomes)
        await self.raw("DELETE FROM response_boundaries")
        await self.repo.save(b)
        await self.raw("UPDATE response_boundaries SET sent_at='2026-10-02 13:00:00'")
        self.assertEqual((await self.repo.get_by_id(rid)).sent_at, T0 + timedelta(hours=1))
        await self.raw("DELETE FROM response_boundaries")
        await self.repo.save(b)
        await self.raw("UPDATE response_boundaries SET chat_id=6")
        with self.assertRaises(BoundaryCorrupt):
            await self.repo.save(b)                                        # corrupt row never taken for "identical"
        with self.assertRaises(BoundaryCorrupt):
            await self.repo.get_by_decision_id("pd_1")

    async def test_append_only_api(self):
        public = {n for n in dir(ResponseBoundaryRepository) if not n.startswith("_")}
        self.assertEqual(public, {"save", "get_by_id", "get_by_decision_id", "exists"})
        self.assertTrue(issubclass(BoundaryConflict, BoundaryStoreError) and issubclass(BoundaryCorrupt, BoundaryStoreError))
        import ast
        tree = ast.parse((ROOT / "ares_response_boundary" / "repository.py").read_text(encoding="utf-8"))
        for n in ast.walk(tree):
            if isinstance(n, ast.Call):
                f = n.func
                nm = f.id if isinstance(f, ast.Name) else f.attr if isinstance(f, ast.Attribute) else ""
                self.assertNotIn(nm, {"update", "delete", "merge", "on_conflict_do_update", "create_all", "text", "now", "utcnow"}, nm)

    async def test_deterministic_ids_across_runs(self):
        a, b = sent(), sent()
        self.assertEqual(a.response_boundary_id, b.response_boundary_id)
        self.assertEqual(json.dumps(a.to_dict(), sort_keys=True), json.dumps(b.to_dict(), sort_keys=True))


if __name__ == "__main__":
    unittest.main()
