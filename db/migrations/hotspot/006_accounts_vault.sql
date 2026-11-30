-- M5: аккаунты, SIM, хранилище секретов.
-- Только учёт: аккаунты, которыми оператор вправе управлять. Прокси на аккаунт, подмена отпечатков
-- и автономное ведение аккаунтов агентом в системе отсутствуют (Requirements Lock).

CREATE TABLE sim (
  id         uuid PRIMARY KEY,
  msisdn     text,                         -- номер телефона
  iccid      text CHECK (iccid IS NULL OR iccid ~ '^[0-9]{18,22}$'),
  operator   text NOT NULL DEFAULT '',
  device_id  text REFERENCES device(id),
  slot       smallint CHECK (slot IS NULL OR slot IN (1, 2)),
  status     text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive','blocked','retired')),
  notes      text NOT NULL DEFAULT '',
  created_by uuid REFERENCES app_user(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX sim_msisdn_idx ON sim (msisdn) WHERE msisdn IS NOT NULL AND status <> 'retired';
CREATE UNIQUE INDEX sim_iccid_idx ON sim (iccid) WHERE iccid IS NOT NULL;
CREATE INDEX sim_device_idx ON sim (device_id);

CREATE TABLE account (
  id           uuid PRIMARY KEY,
  platform     text NOT NULL CHECK (platform ~ '^[a-z0-9_]{2,32}$'),
  handle       text NOT NULL,              -- логин / имя пользователя на платформе
  display_name text NOT NULL DEFAULT '',
  device_id    text REFERENCES device(id),
  sim_id       uuid REFERENCES sim(id),
  status       text NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','restricted','banned','retired')),
  notes        text NOT NULL DEFAULT '',   -- без паролей: для них есть хранилище
  created_by   uuid REFERENCES app_user(id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX account_handle_idx ON account (platform, lower(handle));
CREATE INDEX account_device_idx ON account (device_id);

-- Секреты: в базе только шифротекст (libsodium XChaCha20-Poly1305) и nonce. Ключ — в macOS Keychain.
CREATE TABLE secret (
  id               uuid PRIMARY KEY,
  owner_type       text NOT NULL CHECK (owner_type IN ('account','sim','system')),
  owner_id         text NOT NULL,
  kind             text NOT NULL CHECK (kind IN ('password','totp_seed','backup_codes','pin','puk','api_key','other')),
  label            text NOT NULL DEFAULT '',
  ciphertext       bytea NOT NULL,
  nonce            bytea NOT NULL,
  key_version      smallint NOT NULL DEFAULT 1,
  created_by       uuid REFERENCES app_user(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  last_revealed_at timestamptz,
  reveal_count     integer NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX secret_owner_kind_idx ON secret (owner_type, owner_id, kind, label);
