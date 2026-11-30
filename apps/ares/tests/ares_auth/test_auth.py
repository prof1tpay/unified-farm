import asyncio
import json
import unittest

import httpx
from fastapi import Depends, FastAPI, Header, HTTPException
from sqlalchemy import String, Text
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column
from sqlalchemy.pool import StaticPool

from ares_auth.api import build_router
from ares_auth.core import AuthError, AuthService, K_PENDING, K_REC, K_TOTP, totp_at, totp_match
from ares_secrets.crypto import MASTER_ENV, SecretBox, generate_master_key


class Base(DeclarativeBase):
    pass


class BotState(Base):
    __tablename__ = "bot_state"
    key: Mapped[str] = mapped_column(String(64), primary_key=True)
    value: Mapped[str] = mapped_column(Text, default="")


class Sess(Base):
    __tablename__ = "admin_sessions"
    token_hash: Mapped[str] = mapped_column(String(64), primary_key=True)


NOW = [1_800_000_000.0]


def run(coro):
    return asyncio.new_event_loop().run_until_complete(coro)


KEY = generate_master_key()


class Env:
    def __init__(self, key=KEY):
        eng = create_async_engine("sqlite+aiosqlite://", poolclass=StaticPool, connect_args={"check_same_thread": False})
        run(self._init(eng))
        self.sf = async_sessionmaker(eng, expire_on_commit=False)
        self.svc = AuthService(self.sf, BotState, "env-password-1", Sess, now=lambda: NOW[0], box=SecretBox({MASTER_ENV: key} if key else {}))

    async def _init(self, eng):
        async with eng.begin() as c:
            await c.run_sync(Base.metadata.create_all)


class CoreTests(unittest.TestCase):
    def test_rfc6238_vector(self):
        # RFC 6238 SHA1 secret "12345678901234567890", T=59 -> 94287082 (8 digits) => last 6 = 287082
        import base64
        sec = base64.b32encode(b"12345678901234567890").decode()
        self.assertEqual(totp_at(sec, 59 // 30), "287082")
        self.assertEqual(totp_match(sec, "287082", 0, 59), 1)
        self.assertIsNone(totp_match(sec, "287082", 1, 59))  # replay
        self.assertIsNone(totp_match(sec, "12345", 0, 59))

    def test_env_password_then_change(self):
        e = Env()
        self.assertTrue(run(e.svc.check_password("env-password-1")))
        self.assertFalse(run(e.svc.check_password("nope")))
        with self.assertRaises(AuthError) as c:
            run(e.svc.change_password("bad", "new-password-123"))
        self.assertEqual(c.exception.code, "wrong_current_password")
        with self.assertRaises(AuthError) as c:
            run(e.svc.change_password("env-password-1", "short"))
        self.assertEqual(c.exception.code, "password_too_short")
        run(e.svc.change_password("env-password-1", "new-password-123"))
        self.assertTrue(run(e.svc.check_password("new-password-123")))
        self.assertFalse(run(e.svc.check_password("env-password-1")))  # env password dead after change

    def test_totp_flow_and_recovery(self):
        e = Env()
        self.assertTrue(run(e.svc.verify_second_factor("")))  # not enabled -> no factor needed
        setup = run(e.svc.totp_begin())
        self.assertNotIn("password", json.dumps(setup).lower())
        with self.assertRaises(AuthError):
            run(e.svc.totp_confirm("000000"))
        code = totp_at(setup["secret"], int(NOW[0] // 30))
        rec = run(e.svc.totp_confirm(code))
        self.assertEqual(len(rec), 8)
        self.assertTrue(run(e.svc.totp_enabled()))
        self.assertFalse(run(e.svc.verify_second_factor(code)))  # same step reused
        NOW[0] += 30
        self.assertTrue(run(e.svc.verify_second_factor(totp_at(setup["secret"], int(NOW[0] // 30)))))
        self.assertFalse(run(e.svc.verify_second_factor("000000")))
        self.assertTrue(run(e.svc.verify_second_factor(rec[0])))
        self.assertFalse(run(e.svc.verify_second_factor(rec[0])))  # single use
        self.assertEqual(run(e.svc.recovery_left()), 7)
        async def raw():
            async with e.sf() as db:
                return (await db.get(BotState, K_REC)).value
        self.assertNotIn(rec[1], run(raw()))  # only hashes stored

    def test_reset_with_operator_token_and_recovery(self):
        e = Env()
        with self.assertRaises(AuthError):
            run(e.svc.reset_complete("garbage", "brand-new-pass-1"))
        tok = run(e.svc.reset_issue())
        run(e.svc.reset_complete(tok, "brand-new-pass-1"))
        self.assertTrue(run(e.svc.check_password("brand-new-pass-1")))
        with self.assertRaises(AuthError):
            run(e.svc.reset_complete(tok, "another-pass-123"))  # single use
        tok2 = run(e.svc.reset_issue())
        NOW[0] += 901
        with self.assertRaises(AuthError):
            run(e.svc.reset_complete(tok2, "another-pass-123"))  # expired
        setup = run(e.svc.totp_begin())
        rec = run(e.svc.totp_confirm(totp_at(setup["secret"], int(NOW[0] // 30))))
        run(e.svc.reset_complete(rec[2], "via-recovery-pass1"))
        self.assertTrue(run(e.svc.check_password("via-recovery-pass1")))

    def test_disable_requires_password_and_code(self):
        e = Env()
        setup = run(e.svc.totp_begin())
        NOW[0] += 60
        rec = run(e.svc.totp_confirm(totp_at(setup["secret"], int(NOW[0] // 30))))
        with self.assertRaises(AuthError):
            run(e.svc.totp_disable("wrong", rec[0]))
        run(e.svc.totp_disable("env-password-1", rec[0]))
        self.assertFalse(run(e.svc.totp_enabled()))


class EncryptionTests(unittest.TestCase):
    def _raw(self, e, k):
        async def f():
            async with e.sf() as db:
                r = await db.get(BotState, k)
                return r.value if r else None
        return run(f())

    def test_secret_never_plaintext_and_survives_restart(self):
        e = Env()
        setup = run(e.svc.totp_begin())
        sec = setup["secret"]
        self.assertNotIn(sec, self._raw(e, K_PENDING))
        rec = run(e.svc.totp_confirm(totp_at(sec, int(NOW[0] // 30))))
        stored = self._raw(e, K_TOTP)
        self.assertNotIn(sec, stored)
        self.assertIsNone(self._raw(e, K_PENDING))
        # "restart": brand-new service + brand-new SecretBox from the same env key, same DB
        e2 = Env.__new__(Env)
        e2.sf = e.sf
        e2.svc = AuthService(e.sf, BotState, "env-password-1", Sess, now=lambda: NOW[0] + 30, box=SecretBox({MASTER_ENV: KEY}))
        self.assertTrue(run(e2.svc.verify_second_factor(totp_at(sec, int((NOW[0] + 30) // 30)))))
        self.assertTrue(run(e2.svc.verify_second_factor(rec[0])))
        run(e2.svc.totp_disable("env-password-1", rec[1]))
        self.assertIsNone(self._raw(e, K_TOTP))

    def test_no_master_key_refuses_setup(self):
        e = Env(key="")
        with self.assertRaises(AuthError) as c:
            run(e.svc.totp_begin())
        self.assertEqual(c.exception.code, "master_key_unavailable")
        self.assertIsNone(self._raw(e, K_PENDING))

    def test_wrong_key_fails_closed(self):
        e = Env()
        setup = run(e.svc.totp_begin())
        run(e.svc.totp_confirm(totp_at(setup["secret"], int(NOW[0] // 30))))
        bad = AuthService(e.sf, BotState, "x", Sess, now=lambda: NOW[0] + 30, box=SecretBox({MASTER_ENV: generate_master_key()}))
        self.assertTrue(run(bad.totp_enabled()))
        self.assertFalse(run(bad.verify_second_factor(totp_at(setup["secret"], int((NOW[0] + 30) // 30)))))

    def test_ciphertext_bound_to_slot(self):
        e = Env()
        setup = run(e.svc.totp_begin())
        async def swap():
            async with e.sf() as db:
                row = await db.get(BotState, K_PENDING)
                db.add(BotState(key=K_TOTP, value=row.value))
                await db.commit()
        run(swap())
        self.assertFalse(run(e.svc.verify_second_factor(totp_at(setup["secret"], int(NOW[0] // 30)))))


class ApiTests(unittest.TestCase):
    def setUp(self):
        self.e = Env()
        app = FastAPI()
        async def admin(x_admin_token: str = Header("")):
            if x_admin_token != "good":
                raise HTTPException(401)
        self.audit = []
        async def audit(action, **kw):
            self.audit.append(action)
        app.include_router(build_router(admin, self.e.svc, audit, lambda ip: True, lambda t: "h"))
        self.c = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t")

    def req(self, m, url, **kw):
        return run(self.c.request(m, url, **kw))

    def test_anonymous_and_status(self):
        self.assertEqual(self.req("GET", "/api/auth/status").json(), {"totp_enabled": False})
        for m, u in (("POST", "/api/auth/change-password"), ("GET", "/api/auth/totp"), ("POST", "/api/auth/totp/setup")):
            self.assertEqual(self.req(m, u, json={}).status_code, 401)

    def test_change_password_http(self):
        h = {"X-Admin-Token": "good"}
        r = self.req("POST", "/api/auth/change-password", headers=h, json={"current_password": "x", "new_password": "long-enough-pass"})
        self.assertEqual((r.status_code, r.json()["detail"]), (403, "wrong_current_password"))
        r = self.req("POST", "/api/auth/change-password", headers=h, json={"current_password": "env-password-1", "new_password": "long-enough-pass"})
        self.assertEqual(r.status_code, 200)
        self.assertNotIn("long-enough-pass", json.dumps(self.audit))

    def test_totp_http_and_reset(self):
        h = {"X-Admin-Token": "good"}
        s = self.req("POST", "/api/auth/totp/setup", headers=h).json()
        self.assertIn("otpauth://totp/ARES", s["otpauth_uri"])
        r = self.req("POST", "/api/auth/totp/enable", headers=h, json={"code": "111111"})
        self.assertEqual(r.status_code, 400)
        r = self.req("POST", "/api/auth/totp/enable", headers=h, json={"code": totp_at(s["secret"], int(NOW[0] // 30))})
        self.assertEqual(len(r.json()["recovery_codes"]), 8)
        self.assertEqual(self.req("GET", "/api/auth/status").json(), {"totp_enabled": True})
        self.assertEqual(self.req("POST", "/api/auth/reset", json={"code": "bad", "new_password": "long-enough-pass"}).status_code, 400)
        rc = r.json()["recovery_codes"][0]
        self.assertEqual(self.req("POST", "/api/auth/reset", json={"code": rc, "new_password": "long-enough-pass"}).status_code, 200)


if __name__ == "__main__":
    unittest.main()
