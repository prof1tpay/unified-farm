import ast
import asyncio
import hashlib
import hmac
import secrets
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

import httpx
from fastapi import Depends, FastAPI, HTTPException, Request
from sqlalchemy import DateTime, String
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column
from sqlalchemy.pool import StaticPool

from ares_auth.core import AuthService
from ares_auth.core import totp_at
from tests.ares_auth.test_auth import BotState, run, NOW, KEY
from ares_secrets.crypto import MASTER_ENV, SecretBox

MAIN = Path(__file__).resolve().parents[2] / "main.py"


class Base(DeclarativeBase):
    pass


class AdminSession(Base):
    __tablename__ = "admin_sessions"
    token_hash: Mapped[str] = mapped_column(String(64), primary_key=True)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class RealMainAuth(unittest.TestCase):
    """login -> logout -> old token invalid, using the real hash_token / require_admin / auth_login / auth_logout source from main.py."""

    def setUp(self):
        eng = create_async_engine("sqlite+aiosqlite://", poolclass=StaticPool, connect_args={"check_same_thread": False})

        async def init():
            async with eng.begin() as c:
                await c.run_sync(lambda cn: (Base.metadata.create_all(cn), BotState.metadata.create_all(cn)))
        run(init())
        sf = async_sessionmaker(eng, expire_on_commit=False)
        tree = ast.parse(MAIN.read_text())
        want = {"hash_token", "require_admin", "auth_login", "auth_logout"}
        fns = [n for n in tree.body if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.name in want]
        self.assertEqual({f.name for f in fns}, want)
        from pydantic import BaseModel, Field
        from typing import Optional

        class LoginRequest(BaseModel):
            password: Optional[str] = Field(None, min_length=1, max_length=128)
            code: Optional[str] = None

        async def audit_log(*a, **k):
            pass
        ns = dict(hashlib=hashlib, hmac=hmac, secrets=secrets, datetime=datetime, timedelta=timedelta, timezone=timezone, HTTPException=HTTPException,
                  Request=Request, Depends=Depends, SessionLocal=sf, AdminSession=AdminSession, LoginRequest=LoginRequest, audit_log=audit_log,
                  check_login_rate=lambda ip: True, ADMIN_TOKEN_TTL=3600, auth_service=AuthService(sf, BotState, "pw-for-test-1", AdminSession, now=lambda: NOW[0], box=SecretBox({MASTER_ENV: KEY})))
        self.svc = ns["auth_service"]
        app = FastAPI()
        ns["app"] = app
        # keep each function's own decorators (app.post(...)) as in main.py
        lines = MAIN.read_text().splitlines()
        code = "\n".join("\n".join(lines[(f.decorator_list[0].lineno if f.decorator_list else f.lineno) - 1:f.end_lineno]) for f in fns)
        exec(compile(code, "main_auth_extract", "exec"), ns)

        @app.get("/probe")
        async def probe(_=Depends(ns["require_admin"])):
            return {"ok": True}
        self.c = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t")

    def req(self, m, u, **kw):
        return run(self.c.request(m, u, **kw))

    def test_login_logout_invalidates_token(self):
        self.assertEqual(self.req("POST", "/api/auth/login", json={"password": "bad"}).status_code, 401)
        tok = self.req("POST", "/api/auth/login", json={"password": "pw-for-test-1"}).json()["token"]
        h = {"X-Admin-Token": tok}
        self.assertEqual(self.req("GET", "/probe", headers=h).status_code, 200)
        other = self.req("POST", "/api/auth/login", json={"password": "pw-for-test-1"}).json()["token"]
        self.assertEqual(self.req("POST", "/api/auth/logout", headers=h).status_code, 200)
        self.assertEqual(self.req("GET", "/probe", headers=h).status_code, 401)           # old session dead
        self.assertEqual(self.req("GET", "/probe", headers={"X-Admin-Token": other}).status_code, 200)  # only this session ended
        self.assertEqual(self.req("POST", "/api/auth/logout", headers=h).status_code, 401)  # no replay

    def login(self, **body):
        return self.req("POST", "/api/auth/login", json=body)

    def test_password_only_and_totp_only_paths(self):
        # TOTP not enabled: authenticator mode unavailable
        self.assertEqual(self.login(code="123456").json()["detail"], "totp_not_enabled")
        self.assertEqual(self.login().status_code, 401)                       # neither factor
        self.assertEqual(self.login(password="pw-for-test-1").status_code, 200)
        # enable TOTP
        setup = run(self.svc.totp_begin())
        rec = run(self.svc.totp_confirm(totp_at(setup["secret"], int(NOW[0] // 30))))
        # path 1: password alone still works, no code demanded
        self.assertEqual(self.login(password="pw-for-test-1").status_code, 200)
        self.assertEqual(self.login(password="wrong").status_code, 401)
        # path 2: code alone, no password
        NOW[0] += 30
        cur = totp_at(setup["secret"], int(NOW[0] // 30))
        r = self.login(code=cur)
        self.assertEqual(r.status_code, 200)
        tok = r.json()["token"]
        self.assertEqual(self.req("GET", "/probe", headers={"X-Admin-Token": tok}).status_code, 200)
        self.assertEqual(self.login(code=cur).status_code, 401)               # same code cannot be replayed
        self.assertEqual(self.login(code="000000").json()["detail"], "invalid_code")
        self.assertEqual(self.login(code=rec[0]).status_code, 200)            # recovery code works in authenticator mode
        self.assertEqual(self.login(code=rec[0]).status_code, 401)            # and is single use

    def test_code_only_lockout_does_not_block_password(self):
        setup = run(self.svc.totp_begin())
        run(self.svc.totp_confirm(totp_at(setup["secret"], int(NOW[0] // 30))))
        for _ in range(5):
            self.assertEqual(self.login(code="000000").status_code, 401)
        r = self.login(code="000000")
        self.assertEqual((r.status_code, r.json()["detail"]), (429, "totp_locked"))
        NOW[0] += 30
        self.assertEqual(self.login(code=totp_at(setup["secret"], int(NOW[0] // 30))).status_code, 429)  # even a right code is refused while locked
        self.assertEqual(self.login(password="pw-for-test-1").status_code, 200)                           # password path unaffected
        NOW[0] += 901
        self.assertEqual(self.login(code=totp_at(setup["secret"], int(NOW[0] // 30))).status_code, 200)


if __name__ == "__main__":
    unittest.main()
