"""Auth admin API. `build_router(require_admin, service, audit_log, rate_ok, hash_token)`; main.py includes it and keeps /api/auth/login + /logout itself.
  GET  /api/auth/status           public: {"totp_enabled": bool}  (the login screen shows the Password / Authenticator switch only when true)
  POST /api/auth/reset            public, rate limited: {"code","new_password"}  code = operator one-time token or an unused recovery code
  POST /api/auth/change-password  admin: {"current_password","new_password"}
  GET  /api/auth/totp             admin: {"enabled","recovery_left"}
  POST /api/auth/totp/setup | /enable {"code"} | /disable {"password","code"}"""
from typing import Callable

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, Field

from ares_auth.core import AuthError, AuthService, hash_password  # noqa: F401

_STATUS = {"wrong_current_password": 403, "invalid_code": 400, "invalid_reset_code": 400, "password_too_short": 400, "password_too_long": 400,
           "password_unchanged": 400, "already_enabled": 409, "setup_not_started": 409, "master_key_unavailable": 503}


class _ChangeBody(BaseModel):
    current_password: str = Field(..., min_length=1, max_length=128)
    new_password: str = Field(..., min_length=1, max_length=256)


class _ResetBody(BaseModel):
    code: str = Field(..., min_length=1, max_length=64)
    new_password: str = Field(..., min_length=1, max_length=256)


class _CodeBody(BaseModel):
    code: str = Field(..., min_length=1, max_length=32)


class _DisableBody(_CodeBody):
    password: str = Field(..., min_length=1, max_length=128)


def build_router(require_admin: Callable, service: AuthService, audit_log: Callable, rate_ok: Callable, hash_token: Callable) -> APIRouter:
    r = APIRouter()
    ip_of = lambda req: req.client.host if req.client else "unknown"

    def fail(e: AuthError):
        raise HTTPException(status_code=_STATUS.get(e.code, 400), detail=e.code)

    async def limited(req: Request, resp: Response, event: str):
        resp.headers["Cache-Control"] = "no-store"
        if not rate_ok(ip_of(req)):
            await audit_log(event + "_rate_limit", ip=ip_of(req))
            raise HTTPException(status_code=429, detail="Too many attempts")

    @r.get("/api/auth/status")
    async def status(resp: Response):
        resp.headers["Cache-Control"] = "no-store"
        return {"totp_enabled": await service.totp_enabled()}

    @r.post("/api/auth/reset")
    async def reset(req: Request, resp: Response, body: _ResetBody):
        await limited(req, resp, "password_reset")
        try:
            await service.reset_complete(body.code, body.new_password)
        except AuthError as e:
            await audit_log("password_reset_failed", ip=ip_of(req), details=e.code)
            fail(e)
        await audit_log("password_reset", ip=ip_of(req))
        return {"ok": True}

    @r.post("/api/auth/change-password")
    async def change(req: Request, resp: Response, body: _ChangeBody, _=Depends(require_admin)):
        await limited(req, resp, "password_change")
        try:
            await service.change_password(body.current_password, body.new_password, keep_hash=hash_token(req.headers.get("X-Admin-Token", "")))
        except AuthError as e:
            await audit_log("password_change_failed", ip=ip_of(req), details=e.code)
            fail(e)
        await audit_log("password_change", ip=ip_of(req))
        return {"ok": True}

    @r.get("/api/auth/totp")
    async def totp_state(resp: Response, _=Depends(require_admin)):
        resp.headers["Cache-Control"] = "no-store"
        return {"enabled": await service.totp_enabled(), "recovery_left": await service.recovery_left()}

    @r.post("/api/auth/totp/setup")
    async def totp_setup(req: Request, resp: Response, _=Depends(require_admin)):
        resp.headers["Cache-Control"] = "no-store"
        try:
            return await service.totp_begin()
        except AuthError as e:
            fail(e)

    @r.post("/api/auth/totp/enable")
    async def totp_enable(req: Request, resp: Response, body: _CodeBody, _=Depends(require_admin)):
        await limited(req, resp, "totp_enable")
        try:
            codes = await service.totp_confirm(body.code)
        except AuthError as e:
            fail(e)
        await audit_log("totp_enabled", ip=ip_of(req))
        return {"ok": True, "recovery_codes": codes}

    @r.post("/api/auth/totp/disable")
    async def totp_disable(req: Request, resp: Response, body: _DisableBody, _=Depends(require_admin)):
        await limited(req, resp, "totp_disable")
        try:
            await service.totp_disable(body.password, body.code)
        except AuthError as e:
            fail(e)
        await audit_log("totp_disabled", ip=ip_of(req))
        return {"ok": True}

    return r
