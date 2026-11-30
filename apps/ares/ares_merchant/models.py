"""ARES Merchant Cabinet — data model.

Own DeclarativeBase on purpose: tables are created by migration.sql, and this
package must never touch the bot's Base/metadata lifecycle.
"""
from __future__ import annotations

from datetime import datetime

from sqlalchemy import BigInteger, Boolean, DateTime, Integer, Numeric, String, func
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column


class Base(DeclarativeBase):
    pass


class Merchant(Base):
    __tablename__ = "merchants"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    email: Mapped[str] = mapped_column(String(255), unique=True, index=True)
    password_hash: Mapped[str] = mapped_column(String(255))
    name: Mapped[str] = mapped_column(String(120), default="")
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class MerchantSettings(Base):
    __tablename__ = "merchant_settings"

    merchant_id: Mapped[int] = mapped_column(Integer, primary_key=True)
    uplift_enabled: Mapped[bool] = mapped_column(Boolean, default=False)
    bandit_enabled: Mapped[bool] = mapped_column(Boolean, default=False)
    aggression: Mapped[int] = mapped_column(Integer, default=30)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class MerchantLead(Base):
    __tablename__ = "merchant_leads"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    merchant_id: Mapped[int] = mapped_column(Integer, index=True)
    lead_uuid: Mapped[str] = mapped_column(String(36), unique=True)
    telegram_id: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    external_id: Mapped[str] = mapped_column(String(128), default="")
    first_name: Mapped[str] = mapped_column(String(64), default="")
    tags: Mapped[str] = mapped_column(String(255), default="", index=True)
    status: Mapped[str] = mapped_column(String(32), default="new", index=True)
    revenue: Mapped[float] = mapped_column(Numeric(12, 2), default=0)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class BillingTransaction(Base):
    __tablename__ = "billing_transactions"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    merchant_id: Mapped[int] = mapped_column(Integer, index=True)
    type: Mapped[str] = mapped_column(String(16))
    amount: Mapped[float] = mapped_column(Numeric(12, 2))
    status: Mapped[str] = mapped_column(String(16), default="completed")
    comment: Mapped[str] = mapped_column(String(255), default="")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class MerchantIntegrations(Base):
    __tablename__ = "merchant_integrations"

    merchant_id: Mapped[int] = mapped_column(Integer, primary_key=True)
    api_key: Mapped[str] = mapped_column(String(64), unique=True)
    postback_secret: Mapped[str] = mapped_column(String(64))
    webhook_url: Mapped[str] = mapped_column(String(512), default="")
    webhook_method: Mapped[str] = mapped_column(String(8), default="POST")
    bot_token: Mapped[str] = mapped_column(String(255), default="")
    bot_username: Mapped[str] = mapped_column(String(64), default="")
    account_phone: Mapped[str] = mapped_column(String(32), default="")
    account_session: Mapped[str] = mapped_column(default="")
    account_username: Mapped[str] = mapped_column(String(64), default="")
    tg_code_hash: Mapped[str] = mapped_column(String(128), default="")
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class MerchantSession(Base):
    __tablename__ = "merchant_sessions"

    token_hash: Mapped[str] = mapped_column(String(64), primary_key=True)
    merchant_id: Mapped[int] = mapped_column(Integer, index=True)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
