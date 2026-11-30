-- ARES Merchant Cabinet — schema v2: lead tags + real Telegram account linking

ALTER TABLE merchant_leads ADD COLUMN IF NOT EXISTS tags varchar(255) NOT NULL DEFAULT '';

ALTER TABLE merchant_integrations ADD COLUMN IF NOT EXISTS account_phone varchar(32) NOT NULL DEFAULT '';
ALTER TABLE merchant_integrations ADD COLUMN IF NOT EXISTS account_session text NOT NULL DEFAULT '';
ALTER TABLE merchant_integrations ADD COLUMN IF NOT EXISTS account_username varchar(64) NOT NULL DEFAULT '';
ALTER TABLE merchant_integrations ADD COLUMN IF NOT EXISTS tg_code_hash varchar(128) NOT NULL DEFAULT '';
