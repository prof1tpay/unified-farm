import asyncio
import hashlib
import hmac
import logging
import os
import secrets
import time
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from typing import Optional, Dict, List

import aiohttp
from fastapi.middleware.cors import CORSMiddleware
from telethon import TelegramClient, events
from telethon.errors import FloodWaitError
from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import HTMLResponse
from pydantic import BaseModel, Field
from sqlalchemy import (
    BigInteger, Boolean, DateTime, Float, ForeignKey,
    Integer, String, Text, func, select, text
)
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column
from sqlalchemy.pool import NullPool

from dotenv import load_dotenv

load_dotenv()

# ============================================================
# 1. КОНФИГУРАЦИЯ
# ============================================================
API_ID = 2040
API_HASH = "b18441a1ff607e10a989891a5462e627"
PHONE = "+79955364689"

LLM_KEY = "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"
LLM_BASE = "https://openrouter.ai/api/v1"

ADMIN_PASSWORD = "admin123"
DATABASE_URL = "sqlite+aiosqlite:///./data/funnel.db"

LLM_MODEL_CASUAL = "deepseek/deepseek-chat"
LLM_MODEL_HARD = "deepseek/deepseek-reasoner"
LLM_MODEL_ANALYST = "deepseek/deepseek-chat"

LLM_MAX_CONTEXT = 30
LLM_RETRIES = 3
LLM_TIMEOUT = 30
USER_LOCK_TTL = 300
ADMIN_TOKEN_TTL = 43200
AUDIT_RETENTION_DAYS = 90

MODE_CASUAL = "casual"
MODE_HARD = "hard"
MODE_ANALYST = "analyst"
MODE_RETENTION = "retention"

SYSTEM_PROMPTS = {
    MODE_CASUAL: """Ты — Валерия. Общаешься мягко и коротко. Строишь доверие. Не давишь на депозит. Говори коротко, 1-3 фразы. Без маркдауна и без списков. Не признавайся, что ты бот. Если человек сомневается или сопротивляется, не отвечай сама — передай менеджеру.""",
    MODE_HARD: """Ты — Валерия. Умная, уверенная, спокойная. Человек сомневается или упирается. Снимаешь сопротивление и подводишь к депозиту. Не оправдывайся, не умоляй. Отработай боль. Никогда не гарантируй 100%.""",
    MODE_ANALYST: """Ты — аналитик воронки. Анализируешь диалог и постбеки. Определяешь стадию воронки и предлагаешь следующий ход менеджера.""",
    MODE_RETENTION: """Ты — Валерия. Пользователь уже сделал депозит. Твоя цель — удержание и повторные депозиты. Общайся тепло, давай прогнозы, поддерживай интерес. Не дави. Будь полезной.""",
}

MODELS = {
    MODE_CASUAL: LLM_MODEL_CASUAL,
    MODE_HARD: LLM_MODEL_HARD,
    MODE_ANALYST: LLM_MODEL_ANALYST,
    MODE_RETENTION: LLM_MODEL_CASUAL,
}

STAGE_MAP = {
    "visit": "visited",
    "register_start": "registration_started",
    "register_complete": "registered",
    "card_added": "card_added",
    "deposit_attempt": "deposit_attempt",
    "deposit_success": "deposited",
    "withdraw_request": "withdraw_request",
    "withdraw_success": "withdrawn",
    "reject": "rejected",
}
ALLOWED_EVENTS = set(STAGE_MAP.keys())

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(name)s %(message)s"
)
logger = logging.getLogger("funnel-bot")

# ============================================================
# 2. БАЗА ДАННЫХ
# ============================================================
os.makedirs("./data", exist_ok=True)

engine = create_async_engine(DATABASE_URL, poolclass=NullPool)
SessionLocal = async_sessionmaker(engine, expire_on_commit=False)


class Base(DeclarativeBase):
    pass


class User(Base):
    __tablename__ = "users"
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True)
    username: Mapped[Optional[str]] = mapped_column(String(64), nullable=True)
    first_name: Mapped[Optional[str]] = mapped_column(String(64), nullable=True)
    last_name: Mapped[Optional[str]] = mapped_column(String(64), nullable=True)
    regime: Mapped[str] = mapped_column(String(16), default=MODE_CASUAL)
    stage: Mapped[str] = mapped_column(String(32), default="new")
    blocked: Mapped[bool] = mapped_column(Boolean, default=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    last_message_at: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True), nullable=True)


class Dialog(Base):
    __tablename__ = "dialogs"
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    user_id: Mapped[int] = mapped_column(BigInteger, ForeignKey("users.id", ondelete="CASCADE"), index=True)
    role: Mapped[str] = mapped_column(String(16), default="user")
    content: Mapped[str] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class PostbackEvent(Base):
    __tablename__ = "postback_events"
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    idempotency_key: Mapped[str] = mapped_column(String(128), unique=True, index=True)
    user_id: Mapped[int] = mapped_column(BigInteger, ForeignKey("users.id", ondelete="CASCADE"), index=True)
    event: Mapped[str] = mapped_column(String(64), index=True)
    event_id: Mapped[Optional[str]] = mapped_column(String(128), nullable=True, index=True)
    payload: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    amount: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class BotState(Base):
    __tablename__ = "bot_state"
    key: Mapped[str] = mapped_column(String(64), primary_key=True)
    value: Mapped[str] = mapped_column(Text, default="")


class AdminSession(Base):
    __tablename__ = "admin_sessions"
    token_hash: Mapped[str] = mapped_column(String(64), primary_key=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class AuditLog(Base):
    __tablename__ = "audit_logs"
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    action: Mapped[str] = mapped_column(String(64))
    user_id: Mapped[Optional[int]] = mapped_column(BigInteger, nullable=True)
    ip: Mapped[Optional[str]] = mapped_column(String(64), nullable=True)
    details: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class ProcessedUpdate(Base):
    __tablename__ = "processed_updates"
    update_id: Mapped[int] = mapped_column(Integer, primary_key=True)
    processed_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


async def init_db():
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    async with SessionLocal() as db:
        state = await db.get(BotState, "bot_enabled")
        if not state:
            db.add(BotState(key="bot_enabled", value="true"))
            await db.commit()
    logger.info("✅ База данных инициализирована")


async def cleanup_audit_logs():
    try:
        cutoff = datetime.now(timezone.utc) - timedelta(days=AUDIT_RETENTION_DAYS)
        async with SessionLocal() as db:
            await db.execute(AuditLog.__table__.delete().where(AuditLog.created_at < cutoff))
            await db.commit()
    except Exception:
        pass


async def cleanup_processed_updates():
    try:
        cutoff = datetime.now(timezone.utc) - timedelta(days=7)
        async with SessionLocal() as db:
            await db.execute(ProcessedUpdate.__table__.delete().where(ProcessedUpdate.processed_at < cutoff))
            await db.commit()
    except Exception:
        pass


async def audit_log(action: str, user_id: Optional[int] = None, ip: Optional[str] = None, details: Optional[str] = None):
    try:
        async with SessionLocal() as db:
            db.add(AuditLog(action=action, user_id=user_id, ip=ip, details=details[:500] if details else None))
            await db.commit()
    except Exception:
        pass


# ============================================================
# 3. LLM КЛИЕНТ
# ============================================================
class LLMClient:
    def __init__(self):
        self._session: Optional[aiohttp.ClientSession] = None

    async def _get_session(self) -> aiohttp.ClientSession:
        if self._session is None or self._session.closed:
            self._session = aiohttp.ClientSession(
                timeout=aiohttp.ClientTimeout(total=LLM_TIMEOUT),
                connector=aiohttp.TCPConnector(limit=20)
            )
        return self._session

    async def close(self):
        if self._session and not self._session.closed:
            await self._session.close()

    async def generate(self, history, system="", model=""):
        messages = []
        if system:
            messages.append({"role": "system", "content": system})
        messages.extend(history[-LLM_MAX_CONTEXT:])

        if not model:
            model = LLM_MODEL_CASUAL

        payload = {
            "model": model,
            "messages": messages,
            "temperature": 0.7,
            "max_tokens": 800,
        }

        for attempt in range(LLM_RETRIES):
            try:
                session = await self._get_session()
                async with session.post(
                    f"{LLM_BASE}/chat/completions",
                    headers={
                        "Authorization": f"Bearer {LLM_KEY}",
                        "Content-Type": "application/json",
                        "HTTP-Referer": "https://localhost",
                        "X-Title": "Valeria Bot"
                    },
                    json=payload
                ) as resp:
                    if resp.status == 429:
                        retry_after = resp.headers.get("Retry-After", "5")
                        await asyncio.sleep(float(retry_after))
                        continue
                    if resp.status == 401:
                        logger.error("❌ Неверный LLM ключ")
                        return None
                    if resp.status >= 500:
                        await asyncio.sleep(min(2 ** attempt, 10))
                        continue
                    if resp.status != 200:
                        await asyncio.sleep(min(2 ** attempt, 10))
                        continue

                    data = await resp.json()
                    choices = data.get("choices", [])
                    if not choices:
                        continue
                    content = choices[0].get("message", {}).get("content", "").strip()
                    if content:
                        return content

            except Exception as e:
                logger.warning(f"LLM попытка {attempt+1} упала: {e}")
                await asyncio.sleep(min(2 ** attempt, 10))

        logger.error(f"LLM не ответил после {LLM_RETRIES} попыток")
        return None


llm = LLMClient()

# ============================================================
# 4. TELEGRAM USERBOT
# ============================================================
client = TelegramClient("session/valeria", API_ID, API_HASH)


# ============================================================
# 5. USER LOCKS
# ============================================================
class TTLLockCache:
    def __init__(self, max_size: int = 10000, ttl_seconds: float = USER_LOCK_TTL):
        self._locks: Dict[int, asyncio.Lock] = {}
        self._timestamps: Dict[int, float] = {}
        self.max_size = max_size
        self.ttl_seconds = ttl_seconds
        self._cleanup_lock = asyncio.Lock()

    async def get(self, user_id: int) -> asyncio.Lock:
        async with self._cleanup_lock:
            now = time.monotonic()
            expired = [
                k for k, ts in self._timestamps.items()
                if now - ts > self.ttl_seconds and not self._locks.get(k, None).locked()
            ]
            for k in expired:
                self._locks.pop(k, None)
                self._timestamps.pop(k, None)

            lock = self._locks.get(user_id)
            if lock is None:
                if len(self._locks) >= self.max_size:
                    for k in list(self._timestamps.keys()):
                        if not self._locks.get(k, None).locked():
                            self._locks.pop(k, None)
                            self._timestamps.pop(k, None)
                            break
                lock = asyncio.Lock()
                self._locks[user_id] = lock
                self._timestamps[user_id] = now
            else:
                self._timestamps[user_id] = now
            return lock


per_user_locks = TTLLockCache(max_size=10000, ttl_seconds=USER_LOCK_TTL)


async def get_user_lock(user_id: int) -> asyncio.Lock:
    return await per_user_locks.get(user_id)


async def get_or_create_user(db: AsyncSession, user_id: int, username=None, first_name=None) -> User:
    user = await db.get(User, user_id)
    if not user:
        user = User(id=user_id, username=username, first_name=first_name)
        db.add(user)
        try:
            await db.flush()
        except IntegrityError:
            await db.rollback()
            user = await db.get(User, user_id)
    return user


async def is_bot_enabled(db: AsyncSession) -> bool:
    state = await db.get(BotState, "bot_enabled")
    return state.value.lower() != "false" if state else True


async def save_message(db: AsyncSession, user_id: int, role: str, content: str):
    db.add(Dialog(user_id=user_id, role=role, content=content[:4000]))


def build_history(rows) -> list:
    return [{"role": r[0], "content": r[1]} for r in rows]


def split_long_message(text: str, max_len: int = 4000) -> List[str]:
    if len(text) <= max_len:
        return [text]
    parts = []
    while text:
        if len(text) <= max_len:
            parts.append(text)
            break
        split_at = text.rfind(" ", 0, max_len)
        if split_at == -1:
            split_at = max_len
        parts.append(text[:split_at])
        text = text[split_at:].lstrip()
    return parts


# ============================================================
# 6. ОБРАБОТЧИК СООБЩЕНИЙ
# ============================================================
ME_ID = None

@client.on(events.NewMessage(incoming=True))
async def on_message(event):
    global ME_ID
    
    if not event.is_private:
        return
    
    if ME_ID is None:
        me = await client.get_me()
        ME_ID = me.id
    
    if event.sender_id == ME_ID:
        return
    
    chat_id = event.sender_id
    text = event.message.message or ""
    
    if not text.strip():
        return
    
    lock = await get_user_lock(chat_id)
    
    async with lock:
        async with SessionLocal() as db:
            if not await is_bot_enabled(db):
                return
            
            user = await get_or_create_user(db, chat_id, event.sender.username, event.sender.first_name)
            if user.blocked:
                return
            
            await save_message(db, chat_id, "user", text)
            user.last_message_at = datetime.now(timezone.utc)
            await db.commit()
            
            rows = (await db.execute(
                select(Dialog.role, Dialog.content)
                .where(Dialog.user_id == chat_id)
                .order_by(Dialog.id.desc())
                .limit(LLM_MAX_CONTEXT)
            )).all()
            history = build_history(list(reversed(rows)))
        
        regime = user.regime
        system = SYSTEM_PROMPTS.get(regime, SYSTEM_PROMPTS[MODE_CASUAL])
        model = MODELS.get(regime, LLM_MODEL_CASUAL)
        
        reply = await llm.generate(history, system=system, model=model)
        
        if not reply:
            reply = "Извините, произошла задержка. Попробуйте ещё раз."
        
        try:
            await event.reply(reply)
        except FloodWaitError as e:
            await asyncio.sleep(e.seconds)
            await event.reply(reply)
        except Exception as e:
            logger.error(f"Ошибка отправки: {e}")
            return
        
        async with SessionLocal() as db:
            await save_message(db, chat_id, "assistant", reply)
            user = await db.get(User, chat_id)
            if user:
                user.last_message_at = datetime.now(timezone.utc)
            await db.commit()


# ============================================================
# 7. FASTAPI С CORS
# ============================================================
@asynccontextmanager
async def lifespan(app: FastAPI):
    await init_db()
    await cleanup_audit_logs()
    await cleanup_processed_updates()
    await client.start(phone=PHONE)
    logger.info(f"✅ Userbot запущен")
    yield
    await llm.close()
    await client.disconnect()

app = FastAPI(title="MessiahGPT Control Panel", lifespan=lifespan)

# ============================================================
# 7.1. CORS — ДЛЯ MINI APP
# ============================================================
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# ============================================================
# 8. PYDANTIC МОДЕЛИ
# ============================================================
class LoginRequest(BaseModel):
    password: str = Field(..., min_length=1, max_length=128)


class ClientPatchRequest(BaseModel):
    stage: Optional[str] = Field(None, max_length=32)
    regime: Optional[str] = Field(None, pattern="^(casual|hard|analyst|retention)$")
    blocked: Optional[bool] = None


class PostbackRequest(BaseModel):
    user_id: int = Field(..., gt=0)
    event: str = Field(..., max_length=64)
    event_id: str = Field(..., max_length=128)
    payload: Optional[str] = Field(None, max_length=2000)
    amount: Optional[float] = Field(None, ge=0)
    timestamp: int = Field(..., description="UNIX timestamp")


class LiquidateRequest(BaseModel):
    confirm: str = Field(..., description="Должно быть 'DELETE'")

# ============================================================
# 9. АВТОРИЗАЦИЯ
# ============================================================
_login_attempts: Dict[str, List[float]] = {}

def check_login_rate(ip: str) -> bool:
    now = time.monotonic()
    attempts = _login_attempts.get(ip, [])
    attempts = [t for t in attempts if now - t < 60]
    for key in list(_login_attempts.keys()):
        if len(_login_attempts.get(key, [])) > 0:
            _login_attempts[key] = [t for t in _login_attempts[key] if now - t < 60]
        if not _login_attempts.get(key, []):
            del _login_attempts[key]
    if len(attempts) >= 5:
        return False
    attempts.append(now)
    _login_attempts[ip] = attempts
    return True


def hash_token(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


async def require_admin(request: Request):
    token = request.headers.get("X-Admin-Token", "")
    if not token:
        raise HTTPException(status_code=401, detail="Missing token")
    token_hash = hash_token(token)
    async with SessionLocal() as db:
        sess = await db.get(AdminSession, token_hash)
        if not sess or sess.expires_at.replace(tzinfo=timezone.utc) < datetime.now(timezone.utc):
            if sess:
                await db.delete(sess)
                await db.commit()
            raise HTTPException(status_code=401, detail="Invalid or expired token")
    return token


# ============================================================
# 10. API ЭНДПОИНТЫ
# ============================================================
@app.get("/health")
async def health():
    return {"status": "ok", "database": "ok"}

@app.post("/api/auth/login")
async def auth_login(request: Request, body: LoginRequest):
    ip = request.client.host if request.client else "unknown"
    if not check_login_rate(ip):
        await audit_log("login_failed_rate_limit", ip=ip)
        raise HTTPException(status_code=429, detail="Too many login attempts")
    if not hmac.compare_digest(body.password.encode(), ADMIN_PASSWORD.encode()):
        await audit_log("login_failed_wrong_password", ip=ip)
        raise HTTPException(status_code=401, detail="Wrong password")
    token = secrets.token_urlsafe(32)
    token_hash = hash_token(token)
    expires_at = datetime.now(timezone.utc) + timedelta(seconds=ADMIN_TOKEN_TTL)
    async with SessionLocal() as db:
        await db.execute(AdminSession.__table__.delete().where(AdminSession.expires_at < datetime.now(timezone.utc)))
        db.add(AdminSession(token_hash=token_hash, expires_at=expires_at))
        await db.commit()
    await audit_log("login_success", ip=ip)
    return {"token": token, "expires_at": expires_at.isoformat()}


@app.post("/api/auth/logout")
async def auth_logout(request: Request, _=Depends(require_admin)):
    token = request.headers.get("X-Admin-Token", "")
    if token:
        token_hash = hash_token(token)
        async with SessionLocal() as db:
            sess = await db.get(AdminSession, token_hash)
            if sess:
                await db.delete(sess)
                await db.commit()
                await audit_log("logout", ip=request.client.host if request.client else "unknown")
    return {"ok": True}


# ============================================================
# 11. MESSIAHGPT СТИЛЬ — ПОЛНАЯ АДМИНКА
# ============================================================
PANEL_HTML = """
<!DOCTYPE html>
<html lang="ru">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>MessiahGPT Control Panel</title>
    <style>
        * { margin: 0; padding: 0; box-sizing: border-box; }
        
        :root {
            --bg: #05060a;
            --glass: rgba(255, 255, 255, 0.04);
            --glass-strong: rgba(255, 255, 255, 0.08);
            --border: rgba(255, 255, 255, 0.1);
            --neon: #00ff88;
            --neon-soft: #00ff88cc;
            --gold: #facc15;
            --red: #ff3b30;
            --text-dim: rgba(255, 255, 255, 0.5);
        }
        
        body {
            background: radial-gradient(circle at 20% 10%, #0a0e1a, var(--bg) 60%);
            color: #fff;
            font-family: -apple-system, BlinkMacSystemFont, sans-serif;
            padding: 16px;
            min-height: 100vh;
            overflow-x: hidden;
        }
        
        h1 {
            font-size: 22px;
            margin-bottom: 4px;
            text-align: center;
            background: linear-gradient(90deg, #fff, var(--neon));
            -webkit-background-clip: text;
            background-clip: text;
            color: transparent;
        }
        
        .subtitle { 
            text-align: center; 
            color: var(--text-dim); 
            font-size: 12px; 
            margin-bottom: 20px; 
        }
        
        .pulse-dot {
            display: inline-block;
            width: 6px;
            height: 6px;
            border-radius: 50%;
            background: var(--neon);
            box-shadow: 0 0 8px var(--neon);
            margin-right: 6px;
            animation: pulse 1.5s infinite;
        }
        
        @keyframes pulse {
            0% { opacity: 0.2; }
            50% { opacity: 1; }
            100% { opacity: 0.2; }
        }
        
        .grid {
            display: grid;
            grid-template-columns: 1fr 1fr;
            gap: 10px;
            margin-bottom: 16px;
        }
        
        .card {
            background: var(--glass);
            border: 1px solid var(--border);
            backdrop-filter: blur(24px);
            -webkit-backdrop-filter: blur(24px);
            border-radius: 22px;
            padding: 14px;
            box-shadow: 0 18px 40px rgba(0,0,0,0.35);
            transition: all 0.25s ease;
        }
        
        .card:hover {
            border-color: var(--neon-soft);
            box-shadow: 0 0 30px rgba(0,255,136,0.15);
        }
        
        .label {
            color: var(--text-dim);
            font-size: 12px;
            letter-spacing: 0.3px;
        }
        
        .value {
            font-size: 26px;
            font-weight: 700;
            margin-top: 6px;
        }
        
        table {
            width: 100%;
            border-collapse: collapse;
        }
        
        th, td {
            text-align: left;
            padding: 8px 4px;
            border-bottom: 1px solid var(--border);
        }
        
        th {
            color: var(--text-dim);
            font-size: 12px;
        }
        
        td {
            font-size: 14px;
        }
        
        .client-row {
            cursor: pointer;
            transition: background 0.2s;
        }
        
        .client-row:hover {
            background: var(--glass-strong);
        }
        
        .client-row td:first-child {
            color: var(--neon);
            font-weight: 600;
        }
        
        button {
            width: 100%;
            padding: 12px;
            border-radius: 12px;
            border: none;
            background: var(--neon);
            color: #000;
            font-weight: 700;
            cursor: pointer;
            transition: all 0.2s;
        }
        
        button:hover {
            filter: brightness(1.15);
        }
        
        .btn-off {
            background: var(--red);
            color: #fff;
        }
        
        .danger-btn {
            background: rgba(255,59,48,0.1);
            color: var(--red);
            border: 1px solid var(--red);
        }
        
        .danger-btn:hover {
            background: var(--red);
            color: #fff;
            box-shadow: 0 0 30px rgba(255,59,48,0.4);
        }
        
        .msg {
            padding: 8px;
            margin-bottom: 6px;
            border-radius: 10px;
            font-size: 13px;
        }
        
        .msg-user {
            background: #1c1c1e;
        }
        
        .msg-assistant {
            background: #0a2a1a;
            border: 1px solid rgba(0,255,136,0.2);
        }
        
        .modal-overlay {
            display: none;
            position: fixed;
            top: 0;
            left: 0;
            width: 100%;
            height: 100%;
            background: rgba(0,0,0,0.7);
            backdrop-filter: blur(8px);
            -webkit-backdrop-filter: blur(8px);
            z-index: 1000;
            overflow-y: auto;
            padding: 20px;
        }
        
        .modal-overlay.active {
            display: block;
        }
        
        .modal {
            background: #0d0f14;
            border: 1px solid var(--border);
            border-radius: 22px;
            max-width: 600px;
            margin: 0 auto;
            padding: 20px;
            box-shadow: 0 30px 80px rgba(0,0,0,0.6);
        }
        
        .modal h2 {
            margin-bottom: 12px;
            color: var(--neon);
        }
        
        .modal .close-btn {
            float: right;
            background: none;
            border: none;
            color: var(--text-dim);
            font-size: 24px;
            cursor: pointer;
            width: auto;
        }
        
        input[type="text"], input[type="password"] {
            width: 100%;
            padding: 8px;
            background: var(--glass);
            border: 1px solid var(--border);
            border-radius: 8px;
            color: #fff;
            margin-bottom: 10px;
        }
        
        select {
            width: 100%;
            padding: 8px;
            background: var(--glass);
            border: 1px solid var(--border);
            border-radius: 8px;
            color: #fff;
            margin-bottom: 10px;
        }
        
        .glass-overlay {
            display: none;
            position: fixed;
            top: 0;
            left: 0;
            width: 100%;
            height: 100%;
            z-index: 2000;
            background: linear-gradient(160deg, rgba(0,255,136,0.08), rgba(0,0,0,0.95));
            backdrop-filter: blur(20px);
            -webkit-backdrop-filter: blur(20px);
            animation: glass-in 0.8s ease forwards;
        }
        
        .glass-overlay.active {
            display: flex;
            align-items: center;
            justify-content: center;
        }
        
        .glass-core {
            text-align: center;
            padding: 40px;
            border-radius: 50%;
            border: 2px solid var(--neon);
            box-shadow: 0 0 100px rgba(0,255,136,0.5), inset 0 0 60px rgba(0,255,136,0.2);
            animation: pulsate 1.2s infinite;
        }
        
        .glass-core h2 {
            font-size: 32px;
            color: var(--neon);
            letter-spacing: 2px;
        }
        
        .glass-core .countdown {
            font-size: 48px;
            font-weight: 700;
            margin: 16px 0;
            color: #fff;
        }
        
        @keyframes glass-in {
            from { opacity: 0; }
            to { opacity: 1; }
        }
        
        @keyframes pulsate {
            0%, 100% { box-shadow: 0 0 60px rgba(0,255,136,0.4), inset 0 0 40px rgba(0,255,136,0.15); }
            50% { box-shadow: 0 0 120px rgba(0,255,136,0.7), inset 0 0 80px rgba(0,255,136,0.3); }
        }
        
        .tone-badge {
            padding: 2px 8px;
            border-radius: 6px;
            font-size: 11px;
            font-weight: 700;
        }
        
        .tone-casual {
            background: rgba(0,255,136,0.15);
            color: var(--neon);
        }
        
        .tone-hard {
            background: rgba(255,59,48,0.15);
            color: var(--red);
        }
        
        .tone-analyst {
            background: rgba(250,204,21,0.15);
            color: var(--gold);
        }
        
        .tone-retention {
            background: rgba(100,200,255,0.15);
            color: #64c8ff;
        }
    </style>
</head>
<body>
    <h1>⚡ MessiahGPT Control Panel</h1>
    <div class="subtitle"><span class="pulse-dot"></span>funnel active — real target</div>

    <div class="grid">
        <div class="card">
            <div class="label">Leads</div>
            <div class="value" id="leads">—</div>
        </div>
        <div class="card">
            <div class="label">Deposits</div>
            <div class="value" id="deposits">—</div>
        </div>
        <div class="card">
            <div class="label">Conversion</div>
            <div class="value" id="conversion">—</div>
        </div>
        <div class="card">
            <div class="label">Active</div>
            <div class="value" id="active">—</div>
        </div>
    </div>

    <div class="card" style="margin-bottom:16px">
        <div class="label" style="margin-bottom:8px">Auth</div>
        <div style="display:flex; gap:8px;">
            <input type="password" id="adminPassword" placeholder="Enter password" style="flex:2;">
            <button onclick="login()" style="flex:1; width:auto; padding:8px 16px;">Login</button>
            <button onclick="logout()" style="flex:1; width:auto; padding:8px 16px; background:#444; color:#fff;">Logout</button>
        </div>
    </div>

    <div class="card" style="margin-bottom:16px">
        <div class="label" style="margin-bottom:8px">Bot</div>
        <button onclick="toggleBot()" id="toggleBtn">Loading...</button>
    </div>

    <div class="card" style="margin-bottom:16px">
        <div class="label" style="margin-bottom:8px">Clients — click to open dialogue</div>
        <table>
            <thead><tr><th>ID</th><th>Name</th><th>Mode</th><th>Stage</th></tr></thead>
            <tbody id="clients"></tbody>
        </table>
    </div>

    <div class="card" style="margin-bottom:16px">
        <div class="label" style="margin-bottom:8px">Last Messages</div>
        <div id="messages"></div>
    </div>

    <div class="card">
        <button class="danger-btn" onclick="liquidateGlass()">LIQUIDATE GLASS</button>
    </div>

    <!-- Client Dialogue Modal -->
    <div class="modal-overlay" id="clientModal">
        <div class="modal">
            <button class="close-btn" onclick="closeClientModal()">&times;</button>
            <h2 id="modalTitle">Client</h2>
            <div style="margin-bottom:12px">
                <div class="label">Stage</div>
                <input type="text" id="clientStage" placeholder="stage">
                <div class="label">Mode</div>
                <select id="clientRegime">
                    <option value="casual">casual</option>
                    <option value="hard">hard</option>
                    <option value="analyst">analyst</option>
                    <option value="retention">retention</option>
                </select>
                <button onclick="saveClient()" style="width:100%; margin-top:8px;">Save override</button>
                <button onclick="toggleBlockClient()" style="width:100%; margin-top:8px; background:#444; color:#fff;" id="blockBtn">Block</button>
            </div>
            <div id="clientMessages" style="max-height:400px;overflow-y:auto"></div>
            <div class="label" style="margin-top:12px">Postback Events</div>
            <div id="clientEvents"></div>
        </div>
    </div>

    <!-- Glass Liquidation Overlay -->
    <div class="glass-overlay" id="glassOverlay">
        <div class="glass-core">
            <h2>LIQUIDATING</h2>
            <div class="countdown" id="glassCountdown">5</div>
            <div class="label">glass immersion complete</div>
        </div>
    </div>

    <script>
        let token = localStorage.getItem('admin_token') || '';
        let currentClientId = null;
        let currentBlocked = false;
        let loading = false;

        function escapeHtml(text) {
            if (!text) return '';
            const div = document.createElement('div');
            div.textContent = text;
            return div.innerHTML;
        }

        async function api(url, opts = {}) {
            const headers = { 'Content-Type': 'application/json' };
            if (token) headers['X-Admin-Token'] = token;
            const r = await fetch(url, { ...opts, headers });
            if (r.status === 401) {
                token = '';
                localStorage.removeItem('admin_token');
                loadAll();
                throw new Error('unauthorized');
            }
            if (!r.ok) throw new Error('api error ' + r.status);
            return r.json();
        }

        async function login() {
            const pwd = document.getElementById('adminPassword').value;
            try {
                const r = await fetch('/api/auth/login', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ password: pwd })
                });
                if (!r.ok) { alert('Wrong password'); return; }
                const d = await r.json();
                token = d.token;
                localStorage.setItem('admin_token', token);
                loadAll();
            } catch(e) { alert('Login failed'); }
        }

        async function logout() {
            try { await api('/api/auth/logout', { method: 'POST' }); } catch(e) {}
            token = '';
            localStorage.removeItem('admin_token');
            loadAll();
        }

        async function loadAll() {
            if (loading) return;
            loading = true;
            try {
                if (!token) {
                    document.getElementById('clients').innerHTML = '<tr><td colspan="4" style="color:var(--text-dim); text-align:center;">login required</td></tr>';
                    document.getElementById('toggleBtn').textContent = '—';
                    return;
                }
                
                try {
                    const a = await api('/api/analytics');
                    document.getElementById('leads').textContent = a.leads || 0;
                    document.getElementById('deposits').textContent = a.deposits || 0;
                    document.getElementById('conversion').textContent = (a.conversion || 0) + '%';
                    document.getElementById('active').textContent = a.active || 0;
                } catch(e) {}

                try {
                    const c = await api('/api/clients');
                    const t = document.getElementById('clients');
                    t.innerHTML = '';
                    c.forEach(client => {
                        const tr = document.createElement('tr');
                        tr.className = 'client-row';
                        const name = client.first_name || client.username || '—';
                        const tc = 'tone-' + (client.regime || 'casual');
                        tr.innerHTML = `
                            <td>${escapeHtml(String(client.chat_id))}</td>
                            <td>${escapeHtml(name)}</td>
                            <td><span class="tone-badge ${tc}">${escapeHtml(client.regime)}</span></td>
                            <td>${escapeHtml(client.stage)}</td>
                        `;
                        tr.onclick = () => openClient(client.chat_id);
                        t.appendChild(tr);
                    });
                } catch(e) {}

                try {
                    const m = await api('/api/messages');
                    const box = document.getElementById('messages');
                    box.innerHTML = '';
                    m.slice(0, 30).forEach(msg => {
                        const div = document.createElement('div');
                        div.className = 'msg ' + (msg.role === 'user' ? 'msg-user' : 'msg-assistant');
                        const name = msg.role === 'user' ? 'client' : 'Valeria';
                        div.textContent = `[${name}] ${msg.text}`;
                        box.appendChild(div);
                    });
                } catch(e) {}

                try {
                    const s = await api('/api/bot/status');
                    const btn = document.getElementById('toggleBtn');
                    btn.textContent = s.enabled ? '✅ Bot: ON' : '⛔ Bot: OFF';
                    btn.className = s.enabled ? '' : 'btn-off';
                } catch(e) {}
            } finally {
                loading = false;
            }
        }

        async function toggleBot() {
            if (!token) return;
            try {
                await api('/api/bot/toggle', { method: 'POST' });
                loadAll();
            } catch(e) { alert('Toggle failed'); }
        }

        async function openClient(chatId) {
            currentClientId = chatId;
            document.getElementById('clientModal').classList.add('active');
            document.getElementById('modalTitle').textContent = `Client ${chatId}`;

            try {
                const d = await api('/api/clients/' + chatId);
                document.getElementById('clientStage').value = d.client.stage || '';
                document.getElementById('clientRegime').value = d.client.regime || 'casual';
                currentBlocked = !!d.client.blocked;
                document.getElementById('blockBtn').textContent = currentBlocked ? 'Unblock' : 'Block';
                document.getElementById('blockBtn').style.background = currentBlocked ? 'var(--neon)' : '#444';
                document.getElementById('blockBtn').style.color = currentBlocked ? '#000' : '#fff';

                const msgBox = document.getElementById('clientMessages');
                msgBox.innerHTML = '';
                (d.messages || []).forEach(msg => {
                    const div = document.createElement('div');
                    div.className = 'msg ' + (msg.role === 'user' ? 'msg-user' : 'msg-assistant');
                    const name = msg.role === 'user' ? 'client' : 'Valeria';
                    div.textContent = `[${name}] ${msg.text}`;
                    msgBox.appendChild(div);
                });

                const evBox = document.getElementById('clientEvents');
                evBox.innerHTML = '';
                (d.events || []).forEach(ev => {
                    const div = document.createElement('div');
                    div.style.padding = '4px';
                    div.style.fontSize = '12px';
                    div.style.color = 'var(--text-dim)';
                    div.textContent = `${ev.event}${ev.amount ? ' — ' + ev.amount : ''}`;
                    evBox.appendChild(div);
                });
            } catch(e) { alert('Failed to load client'); }
        }

        function closeClientModal() {
            document.getElementById('clientModal').classList.remove('active');
            currentClientId = null;
        }

        async function saveClient() {
            if (!currentClientId) return;
            try {
                await api('/api/clients/' + currentClientId, {
                    method: 'PATCH',
                    body: JSON.stringify({
                        stage: document.getElementById('clientStage').value,
                        regime: document.getElementById('clientRegime').value
                    })
                });
                closeClientModal();
                loadAll();
            } catch(e) { alert('Save failed'); }
        }

        async function toggleBlockClient() {
            if (!currentClientId) return;
            try {
                await api('/api/clients/' + currentClientId, {
                    method: 'PATCH',
                    body: JSON.stringify({ blocked: !currentBlocked })
                });
                currentBlocked = !currentBlocked;
                document.getElementById('blockBtn').textContent = currentBlocked ? 'Unblock' : 'Block';
                document.getElementById('blockBtn').style.background = currentBlocked ? 'var(--neon)' : '#444';
                document.getElementById('blockBtn').style.color = currentBlocked ? '#000' : '#fff';
                loadAll();
            } catch(e) { alert('Block toggle failed'); }
        }

        function liquidateGlass() {
            if (!token) return;
            const confirmation = prompt('Type "DELETE" to confirm:');
            if (confirmation !== 'DELETE') {
                alert('Liquidation cancelled');
                return;
            }
            
            const overlay = document.getElementById('glassOverlay');
            overlay.classList.add('active');

            let count = 5;
            const countdown = document.getElementById('glassCountdown');
            countdown.textContent = count;

            const interval = setInterval(() => {
                count--;
                if (count <= 0) {
                    clearInterval(interval);
                    api('/api/glass/liquidate', {
                        method: 'POST',
                        body: JSON.stringify({ confirm: 'DELETE' })
                    })
                    .then(() => {
                        overlay.classList.remove('active');
                        loadAll();
                    })
                    .catch(() => {
                        overlay.classList.remove('active');
                        alert('Liquidation failed');
                    });
                } else {
                    countdown.textContent = count;
                }
            }, 1000);
        }

        loadAll();
        setInterval(loadAll, 15000);
    </script>
</body>
</html>
"""

@app.get("/app", response_class=HTMLResponse)
async def panel():
    return HTMLResponse(content=PANEL_HTML)


@app.get("/api/analytics")
async def analytics(_=Depends(require_admin)):
    async with SessionLocal() as db:
        leads = await db.scalar(select(func.count(User.id))) or 0
        deposits = await db.scalar(
            select(func.count(func.distinct(PostbackEvent.user_id)))
            .where(PostbackEvent.event == "deposit_success")
        ) or 0
        conversion = round(deposits / leads * 100, 2) if leads else 0
        today = datetime.now(timezone.utc).replace(hour=0, minute=0, second=0)
        active = await db.scalar(
            select(func.count()).select_from(User).where(User.last_message_at >= today)
        ) or 0
    return {"leads": leads, "deposits": deposits, "conversion": conversion, "active": active}


@app.get("/api/clients")
async def clients(_=Depends(require_admin)):
    async with SessionLocal() as db:
        rows = (await db.execute(
            select(User.id, User.first_name, User.username, User.regime, User.stage, User.blocked, User.last_message_at)
            .order_by(User.last_message_at.desc().nullslast())
            .limit(100)
        )).all()
    return [
        {
            "chat_id": r[0],
            "first_name": r[1],
            "username": r[2],
            "regime": r[3],
            "stage": r[4],
            "blocked": r[5],
            "last_message_at": r[6].isoformat() if r[6] else None,
        }
        for r in rows
    ]


@app.get("/api/clients/{chat_id}")
async def client_detail(chat_id: int, _=Depends(require_admin)):
    async with SessionLocal() as db:
        user = await db.get(User, chat_id)
        if not user:
            raise HTTPException(404, "not found")
        msgs = (await db.execute(
            select(Dialog.role, Dialog.content)
            .where(Dialog.user_id == chat_id)
            .order_by(Dialog.id.desc())
            .limit(100)
        )).all()
        events = (await db.execute(
            select(PostbackEvent.event, PostbackEvent.amount)
            .where(PostbackEvent.user_id == chat_id)
            .order_by(PostbackEvent.id.desc())
            .limit(50)
        )).all()
    return {
        "client": {"chat_id": chat_id, "regime": user.regime, "stage": user.stage, "blocked": user.blocked},
        "messages": [{"role": r[0], "text": r[1]} for r in reversed(msgs)],
        "events": [{"event": r[0], "amount": r[1]} for r in reversed(events)]
    }


@app.patch("/api/clients/{chat_id}")
async def client_patch(chat_id: int, body: ClientPatchRequest, _=Depends(require_admin)):
    async with SessionLocal() as db:
        user = await db.get(User, chat_id)
        if not user:
            raise HTTPException(404, "not found")
        if body.stage is not None:
            user.stage = body.stage
        if body.regime is not None:
            user.regime = body.regime
        if body.blocked is not None:
            user.blocked = body.blocked
        await db.commit()
    return {"ok": True}


@app.post("/api/postback")
async def postback(request: Request, body: PostbackRequest):
    webhook_secret = "secret123"
    secret = request.headers.get("X-Postback-Secret", "")
    if not hmac.compare_digest(secret, webhook_secret):
        await audit_log("postback_invalid_secret", ip=request.client.host if request.client else "unknown")
        raise HTTPException(403, "Invalid secret")

    now = int(time.time())
    if abs(now - body.timestamp) > 300:
        await audit_log("postback_replay_attempt", ip=request.client.host if request.client else "unknown")
        raise HTTPException(400, "Request timestamp too old")

    if body.event not in ALLOWED_EVENTS:
        raise HTTPException(400, f"Unknown event: {body.event}")

    dedup_key = hashlib.sha256(f"{body.event_id}:{body.user_id}:{body.event}".encode()).hexdigest()

    async with SessionLocal() as db:
        for attempt in range(3):
            try:
                existing = await db.scalar(
                    select(PostbackEvent.id).where(PostbackEvent.idempotency_key == dedup_key)
                )
                if existing:
                    return {"ok": True, "duplicate": True}

                user = await get_or_create_user(db, body.user_id)
                db.add(PostbackEvent(
                    idempotency_key=dedup_key,
                    user_id=body.user_id,
                    event=body.event,
                    event_id=body.event_id,
                    payload=body.payload,
                    amount=body.amount,
                ))

                if body.event in STAGE_MAP:
                    user.stage = STAGE_MAP[body.event]

                if body.event == "deposit_success":
                    user.regime = MODE_RETENTION

                user.last_message_at = datetime.now(timezone.utc)
                await db.commit()
                await audit_log("postback_received", user_id=body.user_id, details=body.event)
                return {"ok": True}

            except IntegrityError:
                await db.rollback()
                if attempt == 2:
                    existing = await db.scalar(
                        select(PostbackEvent.id).where(PostbackEvent.idempotency_key == dedup_key)
                    )
                    if existing:
                        return {"ok": True, "duplicate": True}
                    raise
                await asyncio.sleep(0.1)


@app.get("/api/bot/status")
async def bot_status(_=Depends(require_admin)):
    async with SessionLocal() as db:
        state = await db.get(BotState, "bot_enabled")
    return {"enabled": state.value.lower() != "false" if state else True}


@app.post("/api/bot/toggle")
async def bot_toggle(request: Request, _=Depends(require_admin)):
    async with SessionLocal() as db:
        state = await db.get(BotState, "bot_enabled")
        if not state:
            state = BotState(key="bot_enabled", value="true")
            db.add(state)
        else:
            state.value = "false" if state.value.lower() != "false" else "true"
        await db.commit()
        await audit_log("bot_toggle", ip=request.client.host if request.client else "unknown")
    return {"enabled": state.value.lower() != "false"}


@app.post("/api/glass/liquidate")
async def glass_liquidate(request: Request, body: LiquidateRequest, _=Depends(require_admin)):
    if body.confirm != "DELETE":
        raise HTTPException(400, "Для подтверждения укажите 'DELETE'")
    async with SessionLocal() as db:
        try:
            await db.execute(Dialog.__table__.delete())
            await db.execute(PostbackEvent.__table__.delete())
            await db.execute(User.__table__.delete())
            await db.commit()
            await audit_log("glass_liquidate", ip=request.client.host if request.client else "unknown")
            return {"ok": True, "message": "glass liquidated"}
        except Exception as e:
            await db.rollback()
            logger.error(f"Ошибка при liquidate: {e}")
            raise HTTPException(500, f"Ошибка: {e}")


@app.get("/api/messages")
async def messages(_=Depends(require_admin)):
    async with SessionLocal() as db:
        rows = (await db.execute(
            select(Dialog.user_id, Dialog.role, Dialog.content)
            .order_by(Dialog.id.desc())
            .limit(100)
        )).all()
    return [{"chat_id": r[0], "role": r[1], "text": r[2]} for r in rows]


# ============================================================
# 12. ЗАПУСК НА ПОРТУ 8080
# ============================================================
if __name__ == "__main__":
    import uvicorn
    uvicorn.run("main:app", host="0.0.0.0", port=8080)
