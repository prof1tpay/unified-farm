-- ARES Merchant Cabinet — schema v1
-- Idempotent. Tenant isolation: every row carries merchant_id.

CREATE TABLE IF NOT EXISTS merchants (
    id            serial PRIMARY KEY,
    email         varchar(255) NOT NULL UNIQUE,
    password_hash varchar(255) NOT NULL,
    name          varchar(120) NOT NULL DEFAULT '',
    is_active     boolean NOT NULL DEFAULT true,
    created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS merchant_settings (
    merchant_id    integer PRIMARY KEY REFERENCES merchants(id) ON DELETE CASCADE,
    uplift_enabled boolean NOT NULL DEFAULT false,
    bandit_enabled boolean NOT NULL DEFAULT false,
    aggression     integer NOT NULL DEFAULT 30 CHECK (aggression BETWEEN 0 AND 100),
    updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS merchant_leads (
    id          serial PRIMARY KEY,
    merchant_id integer NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    lead_uuid   varchar(36) NOT NULL UNIQUE,
    telegram_id bigint,
    external_id varchar(128) NOT NULL DEFAULT '',
    first_name  varchar(64) NOT NULL DEFAULT '',
    status      varchar(32) NOT NULL DEFAULT 'new',
    revenue     numeric(12,2) NOT NULL DEFAULT 0,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_merchant_leads_m_created ON merchant_leads(merchant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_merchant_leads_m_status  ON merchant_leads(merchant_id, status);

CREATE TABLE IF NOT EXISTS billing_transactions (
    id          serial PRIMARY KEY,
    merchant_id integer NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    type        varchar(16) NOT NULL CHECK (type IN ('deposit','withdraw')),
    amount      numeric(12,2) NOT NULL CHECK (amount >= 0),
    status      varchar(16) NOT NULL DEFAULT 'completed' CHECK (status IN ('pending','completed','failed')),
    comment     varchar(255) NOT NULL DEFAULT '',
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_billing_m_created ON billing_transactions(merchant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS merchant_integrations (
    merchant_id     integer PRIMARY KEY REFERENCES merchants(id) ON DELETE CASCADE,
    api_key         varchar(64) NOT NULL UNIQUE,
    postback_secret varchar(64) NOT NULL,
    webhook_url     varchar(512) NOT NULL DEFAULT '',
    webhook_method  varchar(8) NOT NULL DEFAULT 'POST' CHECK (webhook_method IN ('GET','POST')),
    bot_token       varchar(255) NOT NULL DEFAULT '',
    bot_username    varchar(64) NOT NULL DEFAULT '',
    updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS merchant_sessions (
    token_hash  varchar(64) PRIMARY KEY,
    merchant_id integer NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    expires_at  timestamptz NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_merchant_sessions_m ON merchant_sessions(merchant_id);

-- Demo merchant (test access, can be removed later)
INSERT INTO merchants (email, password_hash, name)
VALUES ('merchant@demo.io',
        'pbkdf2$0c9200f21afe3bac7288c428e8468ca5$263f61a8daefc4fc32b8dacdc0b1b45f1edc2596130ff637ed9ac23f40c14f93',
        'Demo Merchant')
ON CONFLICT (email) DO NOTHING;

INSERT INTO merchant_settings (merchant_id)
SELECT id FROM merchants WHERE email = 'merchant@demo.io'
ON CONFLICT (merchant_id) DO NOTHING;

INSERT INTO merchant_integrations (merchant_id, api_key, postback_secret)
SELECT id, 'mk_live_bc9228d4ed5c6f70513f88809392d001', 'ps_2fa5dc9f1bc5b1cc2245f4cf31e614cb'
FROM merchants WHERE email = 'merchant@demo.io'
ON CONFLICT (merchant_id) DO NOTHING;
