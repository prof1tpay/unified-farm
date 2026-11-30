#!/usr/bin/env python3
"""Operator tool (server shell only): issue a one-time admin password reset token (valid 15 min).
Enter it under "Forgot password?" on the login screen. `--disable-totp` also turns the authenticator off (lost phone AND recovery codes)."""
import asyncio
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


async def go():
    from dotenv import load_dotenv
    from sqlalchemy import Text, String
    from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
    from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column
    from sqlalchemy.pool import NullPool
    from ares_auth.core import K_LAST, K_PENDING, K_REC, K_TOTP, AuthService
    load_dotenv(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), ".env"))

    class Base(DeclarativeBase):
        pass

    class BotState(Base):  # same table main.py uses; no import of main (it would start the app)
        __tablename__ = "bot_state"
        key: Mapped[str] = mapped_column(String(64), primary_key=True)
        value: Mapped[str] = mapped_column(Text, default="")

    SessionLocal = async_sessionmaker(create_async_engine(os.environ.get("DATABASE_URL") or "sqlite+aiosqlite:///" + os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data", "funnel.db"), poolclass=NullPool), expire_on_commit=False)
    svc = AuthService(SessionLocal, BotState, "")
    if "--disable-totp" in sys.argv:
        async with SessionLocal() as db:
            for k in (K_TOTP, K_PENDING, K_LAST, K_REC):
                await svc._set(db, k, None)
            await db.commit()
        print("authenticator disabled")
    print("reset token (15 min, single use):", await svc.reset_issue())

asyncio.run(go())
