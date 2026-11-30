"""ARES Merchant Cabinet — FastAPI router factory.

Mounted from main.py as:
    from ares_merchant.api import build_router as _merchant_router
    app.include_router(_merchant_router(SessionLocal, audit_log))

Design rules:
- per-merchant tenant isolation: every query filters by merchant_id taken
  from the server-side session, never from client input;
- all queries go through SQLAlchemy parameter binding (no string SQL);
- pages redirect to /merchant/login, JSON APIs return 401;
- this module never writes to bot tables (users, dialogs, ...).
"""
from __future__ import annotations

import csv
import io
import os
import time
import uuid as uuidlib
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Optional
from urllib.parse import urlparse

import aiohttp
from fastapi import APIRouter, File, HTTPException, Request, UploadFile
from fastapi.responses import RedirectResponse, Response
from fastapi.templating import Jinja2Templates
from pydantic import BaseModel
from sqlalchemy import func, select, text
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import async_sessionmaker

from . import security
from .models import (
    BillingTransaction,
    Merchant,
    MerchantIntegrations,
    MerchantLead,
    MerchantSession,
    MerchantSettings,
)

COOKIE = "m_ses"
SESSION_TTL = timedelta(days=7)
PER_PAGE = 50
MAX_IMPORT_ROWS = 5000
MAX_UPLOAD_BYTES = 5 * 1024 * 1024
_STATUSES = ("new", "visited", "registered", "deposited", "rejected")
_STATUS_ALIASES = {
    "new": "new",
    "visit": "visited",
    "visited": "visited",
    "register": "registered",
    "registered": "registered",
    "reg": "registered",
    "deposit": "deposited",
    "deposited": "deposited",
    "ftd": "deposited",
    "reject": "rejected",
    "rejected": "rejected",
}
_PRIVATE_HOSTS = ("localhost", "127.", "0.0.0.0", "10.", "192.168.", "169.254.", "172.16.", "172.17.",
                  "172.18.", "172.19.", "172.20.", "172.21.", "172.22.", "172.23.", "172.24.",
                  "172.25.", "172.26.", "172.27.", "172.28.", "172.29.", "172.30.", "172.31.")

_TEMPLATE_DIR = Path(__file__).resolve().parent.parent / "templates"


def _fmt_money(value) -> str:
    try:
        return f"${float(value):,.2f}".replace(",", " ")
    except Exception:
        return "$0.00"


def _is_public_http_url(raw: str) -> bool:
    try:
        parsed = urlparse(raw)
        if parsed.scheme not in ("http", "https") or not parsed.netloc:
            return False
        host = (parsed.hostname or "").lower()
        return not any(host.startswith(p) or host == p for p in _PRIVATE_HOSTS)
    except Exception:
        return False


class LoginBody(BaseModel):
    email: str
    password: str


class SettingsBody(BaseModel):
    uplift_enabled: bool
    bandit_enabled: bool
    aggression: int


class WebhookBody(BaseModel):
    url: str
    method: str = "POST"
    test: bool = False


class BotTokenBody(BaseModel):
    token: str


class TgPhoneBody(BaseModel):
    phone: str


class TgCodeBody(BaseModel):
    code: str
    password: str = ""


class ChangePasswordBody(BaseModel):
    current: str
    new: str


class BillingBody(BaseModel):
    type: str
    amount: float
    comment: str = ""


def build_router(SessionFactory: async_sessionmaker, audit_log=None) -> APIRouter:
    router = APIRouter()
    templates = Jinja2Templates(directory=str(_TEMPLATE_DIR))
    _login_attempts: dict[str, list[float]] = {}

    async def _audit(event: str, request: Request | None = None) -> None:
        if audit_log is None:
            return
        try:
            ip = request.client.host if (request and request.client) else "unknown"
            await audit_log(event, ip=ip)
        except Exception:
            pass

    async def _merchant(db, request: Request) -> Optional[Merchant]:
        token = request.cookies.get(COOKIE)
        if not token:
            return None
        session = await db.get(MerchantSession, security.sha256_hex(token))
        now = datetime.now(timezone.utc)
        if not session or session.expires_at.replace(tzinfo=timezone.utc) < now:
            return None
        merchant = await db.get(Merchant, session.merchant_id)
        if not merchant or not merchant.is_active:
            return None
        return merchant

    async def _merchant_or_401(request: Request) -> Merchant:
        async with SessionFactory() as db:
            merchant = await _merchant(db, request)
        if merchant is None:
            raise HTTPException(status_code=401, detail="Not authorized")
        return merchant

    async def _balance(db, merchant_id: int) -> float:
        dep = await db.scalar(
            select(func.coalesce(func.sum(BillingTransaction.amount), 0)).where(
                BillingTransaction.merchant_id == merchant_id,
                BillingTransaction.type == "deposit",
                BillingTransaction.status == "completed",
            )
        )
        wdr = await db.scalar(
            select(func.coalesce(func.sum(BillingTransaction.amount), 0)).where(
                BillingTransaction.merchant_id == merchant_id,
                BillingTransaction.type == "withdraw",
                BillingTransaction.status == "completed",
            )
        )
        return float(dep) - float(wdr)

    # ------------------------------------------------------------------ pages

    @router.get("/merchant/login", response_class=Response)
    async def page_login(request: Request):
        async with SessionFactory() as db:
            if await _merchant(db, request):
                return RedirectResponse("/merchant", 303)
        return templates.TemplateResponse(request, "merchant/login.html", {"error": ""})

    @router.get("/merchant")
    async def page_dashboard(request: Request):
        async with SessionFactory() as db:
            merchant = await _merchant(db, request)
            if merchant is None:
                return RedirectResponse("/merchant/login", 303)
            day_start = func.date_trunc("day", func.now())
            leads_today = await db.scalar(
                select(func.count()).select_from(MerchantLead).where(
                    MerchantLead.merchant_id == merchant.id, MerchantLead.created_at >= day_start))
            dep_today = await db.scalar(
                select(func.count()).select_from(MerchantLead).where(
                    MerchantLead.merchant_id == merchant.id,
                    MerchantLead.status == "deposited",
                    MerchantLead.updated_at >= day_start))
            leads_total = await db.scalar(
                select(func.count()).select_from(MerchantLead).where(MerchantLead.merchant_id == merchant.id))
            dep_total = await db.scalar(
                select(func.count()).select_from(MerchantLead).where(
                    MerchantLead.merchant_id == merchant.id, MerchantLead.status == "deposited"))
            revenue_total = await db.scalar(
                select(func.coalesce(func.sum(MerchantLead.revenue), 0)).where(
                    MerchantLead.merchant_id == merchant.id, MerchantLead.status == "deposited"))
            balance = await _balance(db, merchant.id)
            tx_rows = (await db.execute(
                select(BillingTransaction)
                .where(BillingTransaction.merchant_id == merchant.id)
                .order_by(BillingTransaction.created_at.desc()).limit(5))).scalars().all()
            settings = await db.get(MerchantSettings, merchant.id)
            if settings is None:
                settings = MerchantSettings(merchant_id=merchant.id, uplift_enabled=False,
                                            bandit_enabled=False, aggression=30)
            integ = await db.get(MerchantIntegrations, merchant.id)
            stage_rows = (await db.execute(
                select(MerchantLead.status, func.count()).where(
                    MerchantLead.merchant_id == merchant.id).group_by(MerchantLead.status))).all()
            stages = {s: int(c) for s, c in stage_rows}
            tag_rows = (await db.execute(
                select(MerchantLead.tags).where(
                    MerchantLead.merchant_id == merchant.id,
                    MerchantLead.tags != "").limit(200))).scalars().all()

        tag_counts: dict[str, int] = {}
        for raw in tag_rows:
            for tag in str(raw).replace(";", ",").split(","):
                tag = tag.strip()[:32]
                if tag:
                    tag_counts[tag] = tag_counts.get(tag, 0) + 1
        top_tags = sorted(tag_counts.items(), key=lambda kv: (-kv[1], kv[0]))[:8]

        since = datetime.now(timezone.utc) - timedelta(days=13)
        async with SessionFactory() as db:
            chart_rows = (await db.execute(
                select(
                    func.to_char(func.date_trunc("day", MerchantLead.created_at), "YYYY-MM-DD"),
                    func.count(),
                    func.count().filter(MerchantLead.status == "deposited"),
                ).where(MerchantLead.merchant_id == merchant.id, MerchantLead.created_at >= since)
                .group_by(text("1")).order_by(text("1")))).all()
        by_day = {row[0]: (int(row[1]), int(row[2])) for row in chart_rows}
        labels, leads_series, dep_series, cr_series = [], [], [], []
        for i in range(13, -1, -1):
            day = (datetime.now(timezone.utc) - timedelta(days=i)).strftime("%Y-%m-%d")
            leads_n, dep_n = by_day.get(day, (0, 0))
            labels.append(day[5:])
            leads_series.append(leads_n)
            dep_series.append(dep_n)
            cr_series.append(round(dep_n / leads_n * 100, 1) if leads_n else 0)

        ctx = {
            "active": "dashboard",
            "page_title": "Главная",
            "merchant": merchant,
            "balance_str": _fmt_money(balance),
            "leads_today": int(leads_today or 0),
            "dep_today": int(dep_today or 0),
            "conv_today": f"{(dep_today / leads_today * 100):.1f}%" if (leads_today or 0) else "—",
            "revenue_str": _fmt_money(revenue_total or 0),
            "gate_total": int(leads_total or 0),
            "settings": settings,
            "onb": {
                "leads": bool(leads_total),
                "webhook": bool(integ and integ.webhook_url),
                "tg": bool(integ and (integ.bot_username or integ.account_username)),
                "engine": bool(settings.uplift_enabled or settings.bandit_enabled),
            },
            "stages": stages,
            "top_tags": top_tags,
            "chart": {"labels": labels, "leads": leads_series, "deps": dep_series, "cr": cr_series},
            "transactions": [
                {"id": t.id, "type": t.type, "amount": _fmt_money(t.amount), "status": t.status,
                 "comment": t.comment, "date": t.created_at.strftime("%d.%m %H:%M")}
                for t in tx_rows
            ],
        }
        return templates.TemplateResponse(request, "merchant/dashboard.html", ctx)

    @router.get("/merchant/settings")
    async def page_settings(request: Request):
        async with SessionFactory() as db:
            merchant = await _merchant(db, request)
            if merchant is None:
                return RedirectResponse("/merchant/login", 303)
            settings = await db.get(MerchantSettings, merchant.id)
            if settings is None:
                settings = MerchantSettings(merchant_id=merchant.id, uplift_enabled=False,
                                            bandit_enabled=False, aggression=30)
        return templates.TemplateResponse(request, "merchant/settings.html", {
            "active": "settings", "page_title": "Настройки движка",
            "merchant": merchant, "settings": settings,
        })

    @router.get("/merchant/integrations")
    async def page_integrations(request: Request):
        async with SessionFactory() as db:
            merchant = await _merchant(db, request)
            if merchant is None:
                return RedirectResponse("/merchant/login", 303)
            integ = await db.get(MerchantIntegrations, merchant.id)
        return templates.TemplateResponse(request, "merchant/integrations.html", {
            "active": "integrations", "page_title": "Интеграции",
            "merchant": merchant, "integ": integ,
        })

    @router.get("/merchant/leads")
    async def page_leads(request: Request, status: str = "", tag: str = "", q: str = "",
                         page: int = 1, imported: int = -1, skipped: int = -1):
        async with SessionFactory() as db:
            merchant = await _merchant(db, request)
            if merchant is None:
                return RedirectResponse("/merchant/login", 303)
            query = select(MerchantLead).where(MerchantLead.merchant_id == merchant.id)
            if status in _STATUSES:
                query = query.where(MerchantLead.status == status)
            if tag.strip():
                query = query.where(MerchantLead.tags.ilike(f"%{tag.strip()[:32]}%"))
            if q.strip():
                needle = f"%{q.strip()[:64]}%"
                query = query.where(
                    (MerchantLead.first_name.ilike(needle))
                    | (MerchantLead.lead_uuid.ilike(needle))
                    | (MerchantLead.external_id.ilike(needle))
                )
            total = await db.scalar(select(func.count()).select_from(query.subquery()))
            pages = max(1, -(-int(total or 0) // PER_PAGE))
            page = min(max(1, page), pages)
            leads = (await db.execute(
                query.order_by(MerchantLead.created_at.desc())
                .offset((page - 1) * PER_PAGE).limit(PER_PAGE))).scalars().all()
            tag_rows = (await db.execute(
                select(MerchantLead.tags).where(
                    MerchantLead.merchant_id == merchant.id, MerchantLead.tags != ""))).scalars().all()

        tag_counts: dict[str, int] = {}
        for raw in tag_rows:
            for t in str(raw).replace(";", ",").split(","):
                t = t.strip()[:32]
                if t:
                    tag_counts[t] = tag_counts.get(t, 0) + 1
        tags_all = sorted(tag_counts.items(), key=lambda kv: (-kv[1], kv[0]))[:12]
        return templates.TemplateResponse(request, "merchant/leads.html", {
            "active": "leads", "page_title": "База лидов",
            "merchant": merchant, "leads": leads, "total": int(total or 0),
            "page": page, "pages": pages, "status": status, "tag": tag, "q": q,
            "tags_all": tags_all,
            "statuses": _STATUSES,
            "imported": imported if imported >= 0 else None,
            "skipped": skipped if skipped >= 0 else 0,
        })

    # ------------------------------------------------------------- auth api

    @router.post("/merchant/api/password")
    async def api_change_password(request: Request, body: ChangePasswordBody):
        merchant = await _merchant_or_401(request)
        if len(body.new.strip()) < 8:
            raise HTTPException(400, "Новый пароль — минимум 8 символов")
        if not security.verify_password(body.current, merchant.password_hash):
            await _audit("merchant_password_change_failed", request)
            raise HTTPException(400, "Текущий пароль неверный")
        async with SessionFactory() as db:
            m = await db.get(Merchant, merchant.id)
            m.password_hash = security.hash_password(body.new.strip())
            await db.commit()
        await _audit("merchant_password_changed", request)
        return {"ok": True}

    @router.post("/merchant/api/login")
    async def api_login(request: Request, body: LoginBody):
        ip = request.client.host if request.client else "unknown"
        now_ts = time.time()
        attempts = [t for t in _login_attempts.get(ip, []) if now_ts - t < 300]
        if len(attempts) >= 10:
            raise HTTPException(429, "Слишком много попыток, попробуйте позже")
        attempts.append(now_ts)
        _login_attempts[ip] = attempts

        email = body.email.strip().lower()[:255]
        async with SessionFactory() as db:
            merchant = (await db.execute(
                select(Merchant).where(Merchant.email == email))).scalar_one_or_none()
            if not merchant or not merchant.is_active or not security.verify_password(
                    body.password, merchant.password_hash):
                await _audit("merchant_login_failed", request)
                raise HTTPException(401, "Неверный email или пароль")
            token = security.new_token()
            db.add(MerchantSession(
                token_hash=security.sha256_hex(token),
                merchant_id=merchant.id,
                expires_at=datetime.now(timezone.utc) + SESSION_TTL))
            await db.commit()
        await _audit("merchant_login_ok", request)
        resp = Response('{"ok":true}', media_type="application/json")
        resp.set_cookie(COOKIE, token, max_age=int(SESSION_TTL.total_seconds()),
                        httponly=True, samesite="lax", path="/")
        return resp

    @router.post("/merchant/api/logout")
    async def api_logout(request: Request):
        token = request.cookies.get(COOKIE)
        if token:
            async with SessionFactory() as db:
                existing = await db.get(MerchantSession, security.sha256_hex(token))
                if existing:
                    await db.delete(existing)
                    await db.commit()
        resp = Response('{"ok":true}', media_type="application/json")
        resp.delete_cookie(COOKIE, path="/")
        return resp

    # ----------------------------------------------------------- settings api

    @router.post("/merchant/api/settings")
    async def api_settings(request: Request, body: SettingsBody):
        merchant = await _merchant_or_401(request)
        aggression = max(0, min(100, int(body.aggression)))
        async with SessionFactory() as db:
            stmt = pg_insert(MerchantSettings).values(
                merchant_id=merchant.id,
                uplift_enabled=body.uplift_enabled,
                bandit_enabled=body.bandit_enabled,
                aggression=aggression,
                updated_at=func.now(),
            ).on_conflict_do_update(
                index_elements=[MerchantSettings.merchant_id],
                set_={"uplift_enabled": body.uplift_enabled,
                      "bandit_enabled": body.bandit_enabled,
                      "aggression": aggression,
                      "updated_at": func.now()},
            )
            await db.execute(stmt)
            await db.commit()
        await _audit("merchant_settings_saved", request)
        return {"ok": True, "saved": {"uplift": body.uplift_enabled,
                                      "bandit": body.bandit_enabled, "aggression": aggression}}

    # -------------------------------------------------------- integrations api

    @router.post("/merchant/api/integrations/rotate")
    async def api_rotate(request: Request, body: dict):
        merchant = await _merchant_or_401(request)
        which = str(body.get("which", ""))
        async with SessionFactory() as db:
            integ = await db.get(MerchantIntegrations, merchant.id)
            if integ is None:
                raise HTTPException(404, "Integrations row not found")
            if which == "api_key":
                integ.api_key = security.new_api_key()
            elif which == "postback_secret":
                integ.postback_secret = security.new_postback_secret()
            else:
                raise HTTPException(400, "Unknown key type")
            integ.updated_at = func.now()
            value = integ.api_key if which == "api_key" else integ.postback_secret
            await db.commit()
        await _audit(f"merchant_rotate_{which}", request)
        return {"ok": True, "value": value}

    @router.post("/merchant/api/integrations/webhook")
    async def api_webhook(request: Request, body: WebhookBody):
        merchant = await _merchant_or_401(request)
        url = body.url.strip()[:512]
        method = body.method.upper()
        if method not in ("GET", "POST"):
            raise HTTPException(400, "Метод может быть GET или POST")
        if url and not _is_public_http_url(url):
            raise HTTPException(400, "URL должен быть публичным http(s)-адресом")
        test_status = None
        if url and body.test:
            timeout = aiohttp.ClientTimeout(total=6)
            async with aiohttp.ClientSession(timeout=timeout) as session:
                try:
                    if method == "GET":
                        async with session.get(url, params={"test": "1"}) as resp:
                            test_status = resp.status
                    else:
                        async with session.post(url, json={
                            "event": "test", "merchant_id": merchant.id,
                            "ts": int(time.time())}) as resp:
                            test_status = resp.status
                except Exception as exc:
                    return {"ok": True, "saved": True, "test": {"ok": False, "error": str(exc)[:200]}}
        async with SessionFactory() as db:
            integ = await db.get(MerchantIntegrations, merchant.id)
            if integ is None:
                raise HTTPException(404, "Integrations row not found")
            integ.webhook_url = url
            integ.webhook_method = method
            integ.updated_at = func.now()
            await db.commit()
        await _audit("merchant_webhook_saved", request)
        result = {"ok": True, "saved": True}
        if test_status is not None:
            result["test"] = {"ok": 200 <= test_status < 400, "status": test_status}
        return result

    @router.post("/merchant/api/integrations/bot")
    async def api_bot_token(request: Request, body: BotTokenBody):
        merchant = await _merchant_or_401(request)
        token = body.token.strip()[:255]
        bot_username = ""
        if token:
            try:
                timeout = aiohttp.ClientTimeout(total=8)
                async with aiohttp.ClientSession(timeout=timeout) as session:
                    async with session.get(f"https://api.telegram.org/bot{token}/getMe") as resp:
                        data = await resp.json()
            except Exception as exc:
                raise HTTPException(502, f"Telegram API недоступен: {str(exc)[:120]}")
            if not data.get("ok"):
                raise HTTPException(400, "Telegram отклонил токен (проверьте в @BotFather)")
            bot_username = data["result"].get("username", "")
        async with SessionFactory() as db:
            integ = await db.get(MerchantIntegrations, merchant.id)
            if integ is None:
                raise HTTPException(404, "Integrations row not found")
            integ.bot_token = token
            integ.bot_username = bot_username
            integ.updated_at = func.now()
            await db.commit()
        await _audit("merchant_bot_token_saved", request)
        return {"ok": True, "bot": f"@{bot_username}" if bot_username else ""}

    # -------------------------------------------------------- tg user account

    def _tg_creds() -> tuple[int, str]:
        return int(os.getenv("API_ID", "0") or 0), os.getenv("API_HASH", "")

    @router.post("/merchant/api/integrations/tg-user/request")
    async def api_tg_request(request: Request, body: TgPhoneBody):
        merchant = await _merchant_or_401(request)
        api_id, api_hash = _tg_creds()
        if not api_id or not api_hash:
            raise HTTPException(503, "Telegram API credentials не настроены на сервере")
        phone = body.phone.strip().replace(" ", "").replace("(", "").replace(")", "")
        phone = phone.replace("-", "")[:32]
        if not phone.startswith("+"):
            phone = "+" + phone
        from telethon import TelegramClient
        from telethon.sessions import StringSession
        client = TelegramClient(StringSession(), api_id, api_hash)
        try:
            await client.connect()
            sent = await client.send_code_request(phone)
            session_str = client.session.save()
            code_hash = sent.phone_code_hash or ""
        except Exception as exc:
            raise HTTPException(400, f"Telegram: {str(exc)[:140]}")
        finally:
            try:
                await client.disconnect()
            except Exception:
                pass
        async with SessionFactory() as db:
            integ = await db.get(MerchantIntegrations, merchant.id)
            if integ is None:
                raise HTTPException(404, "Integrations row not found")
            integ.account_phone = phone
            integ.tg_code_hash = code_hash[:128]
            integ.account_session = session_str
            integ.updated_at = func.now()
            await db.commit()
        await _audit("merchant_tg_code_requested", request)
        return {"ok": True, "step": "code"}

    @router.post("/merchant/api/integrations/tg-user/verify")
    async def api_tg_verify(request: Request, body: TgCodeBody):
        merchant = await _merchant_or_401(request)
        async with SessionFactory() as db:
            integ = await db.get(MerchantIntegrations, merchant.id)
            if integ is None or not integ.account_phone or not integ.tg_code_hash:
                raise HTTPException(400, "Сначала запросите код подтверждения")
            api_id, api_hash = _tg_creds()
            from telethon import TelegramClient
            from telethon.errors import (PhoneCodeExpiredError, PhoneCodeInvalidError,
                                         SessionPasswordNeededError)
            from telethon.sessions import StringSession
            client = TelegramClient(StringSession(integ.account_session), api_id, api_hash)
            me_first = ""
            try:
                await client.connect()
                try:
                    await client.sign_in(
                        phone=integ.account_phone,
                        code=body.code.strip()[:16],
                        phone_code_hash=integ.tg_code_hash)
                except SessionPasswordNeededError:
                    if not body.password:
                        raise HTTPException(
                            400, "2FA: на аккаунте включён пароль Telegram — введите его и повторите")
                    await client.sign_in(password=body.password)
                me = await client.get_me()
                username = (me.username or "")[:64]
                me_first = (me.first_name or "")[:64]
                integ.account_session = client.session.save()
                integ.account_username = username
                integ.tg_code_hash = ""
                integ.updated_at = func.now()
                await db.commit()
            except HTTPException:
                raise
            except (PhoneCodeInvalidError, PhoneCodeExpiredError):
                raise HTTPException(400, "Код неверный или истёк — запросите новый")
            except Exception as exc:
                raise HTTPException(400, f"Telegram: {str(exc)[:140]}")
            finally:
                try:
                    await client.disconnect()
                except Exception:
                    pass
        await _audit("merchant_tg_account_linked", request)
        display = f"@{username}" if username else (me_first or "аккаунт")
        return {"ok": True, "account": display}

    @router.post("/merchant/api/integrations/tg-user/unlink")
    async def api_tg_unlink(request: Request):
        merchant = await _merchant_or_401(request)
        async with SessionFactory() as db:
            integ = await db.get(MerchantIntegrations, merchant.id)
            if integ is None:
                raise HTTPException(404, "Integrations row not found")
            integ.account_phone = ""
            integ.account_session = ""
            integ.account_username = ""
            integ.tg_code_hash = ""
            integ.updated_at = func.now()
            await db.commit()
        await _audit("merchant_tg_account_unlinked", request)
        return {"ok": True}

    # ------------------------------------------------------------- billing api

    @router.post("/merchant/api/billing")
    async def api_billing(request: Request, body: BillingBody):
        merchant = await _merchant_or_401(request)
        if body.type != "deposit":
            raise HTTPException(400, "Вывод отключён: списание проходит по счёту за услугу")
        if body.amount <= 0 or body.amount > 1_000_000:
            raise HTTPException(400, "Некорректная сумма")
        async with SessionFactory() as db:
            db.add(BillingTransaction(
                merchant_id=merchant.id, type=body.type, amount=body.amount,
                status="completed", comment=body.comment.strip()[:255] or "кабинет мерчанта"))
            await db.commit()
            new_balance = await _balance(db, merchant.id)
        await _audit(f"merchant_billing_{body.type}", request)
        return {"ok": True, "balance": round(new_balance, 2)}

    # -------------------------------------------------------------- leads api

    @router.post("/merchant/api/leads/import")
    async def api_import(request: Request, file: UploadFile = File(...)):
        merchant = await _merchant_or_401(request)
        raw = await file.read()
        if len(raw) > MAX_UPLOAD_BYTES:
            raise HTTPException(400, "Файл больше 5 МБ")
        content = raw.decode("utf-8-sig", errors="replace")

        inserted = skipped = invalid = 0
        async with SessionFactory() as db:
            def _norm_key(key: str) -> str:
                return key.strip().lower().replace(" ", "_").replace("-", "_")

            reader = csv.DictReader(io.StringIO(content))
            fieldnames = reader.fieldnames
            rows: list[dict] = []
            if fieldnames:
                mapped: dict[str, str] = {}
                for key in fieldnames:
                    k = _norm_key(key)
                    if k in ("telegram_id", "tg_id", "tg", "user_id"):
                        mapped[key] = "telegram_id"
                    elif k in ("first_name", "name", "fname"):
                        mapped[key] = "first_name"
                    elif k in ("status", "stage"):
                        mapped[key] = "status"
                    elif k in ("revenue", "amount", "ltv"):
                        mapped[key] = "revenue"
                    elif k in ("external_id", "click_id", "sub_id", "subid"):
                        mapped[key] = "external_id"
                    elif k in ("tags", "tag", "labels"):
                        mapped[key] = "tags"
                for row in reader:
                    item = {}
                    for src, dst in mapped.items():
                        item[dst] = (row.get(src) or "").strip()
                    rows.append(item)
            else:
                for line in content.splitlines():
                    s = line.strip().split(",")[0].strip()
                    if s:
                        rows.append({"telegram_id": s})

            rows = rows[:MAX_IMPORT_ROWS]
            tg_values = [int(r["telegram_id"]) for r in rows
                         if r.get("telegram_id", "").isdigit()]
            ext_values = [r["external_id"][:128] for r in rows
                          if r.get("external_id") and not r.get("telegram_id", "").isdigit()]
            existing_tg = set()
            existing_ext = set()
            if tg_values:
                existing_tg = set((await db.execute(
                    select(MerchantLead.telegram_id).where(
                        MerchantLead.merchant_id == merchant.id,
                        MerchantLead.telegram_id.in_(tg_values)))).scalars().all())
            if ext_values:
                existing_ext = set((await db.execute(
                    select(MerchantLead.external_id).where(
                        MerchantLead.merchant_id == merchant.id,
                        MerchantLead.external_id.in_(ext_values)))).scalars().all())

            for item in rows:
                status_raw = _STATUS_ALIASES.get((item.get("status") or "new").lower())
                if status_raw is None:
                    invalid += 1
                    continue
                tg_raw = item.get("telegram_id", "")
                telegram_id = int(tg_raw) if tg_raw.isdigit() else None
                external_id = item.get("external_id", "")[:128]
                if telegram_id is not None and telegram_id in existing_tg:
                    skipped += 1
                    continue
                if telegram_id is None and external_id and external_id in existing_ext:
                    skipped += 1
                    continue
                try:
                    revenue = round(float(item.get("revenue", "") or 0), 2)
                except ValueError:
                    revenue = 0.0
                tags = ",".join(t.strip()[:32] for t in
                                str(item.get("tags", "")).replace(";", ",").split(",") if t.strip())[:255]
                db.add(MerchantLead(
                    merchant_id=merchant.id,
                    lead_uuid=str(uuidlib.uuid4()),
                    telegram_id=telegram_id,
                    external_id=external_id,
                    first_name=item.get("first_name", "")[:64],
                    tags=tags,
                    status=status_raw,
                    revenue=revenue,
                ))
                if telegram_id is not None:
                    existing_tg.add(telegram_id)
                elif external_id:
                    existing_ext.add(external_id)
                inserted += 1
            await db.commit()

        await _audit("merchant_leads_import", request)
        return RedirectResponse(f"/merchant/leads?imported={inserted}&skipped={skipped}", 303)

    @router.get("/merchant/leads/export")
    async def api_export(request: Request):
        merchant = await _merchant_or_401(request)
        async with SessionFactory() as db:
            rows = (await db.execute(
                select(MerchantLead).where(MerchantLead.merchant_id == merchant.id)
                .order_by(MerchantLead.created_at.desc()).limit(20000))).scalars().all()
        buf = io.StringIO()
        writer = csv.writer(buf)
        writer.writerow(["lead_uuid", "telegram_id", "external_id", "first_name",
                         "tags", "status", "revenue", "created_at"])
        for lead in rows:
            writer.writerow([
                lead.lead_uuid,
                lead.telegram_id if lead.telegram_id is not None else "",
                lead.external_id,
                lead.first_name,
                lead.tags,
                lead.status,
                f"{float(lead.revenue):.2f}",
                lead.created_at.strftime("%Y-%m-%d %H:%M:%S"),
            ])
        await _audit("merchant_leads_export", request)
        return Response(buf.getvalue(), media_type="text/csv; charset=utf-8",
                        headers={"Content-Disposition": "attachment; filename=ares_leads.csv"})

    return router
