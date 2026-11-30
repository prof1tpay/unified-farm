-- M1: пользователи, сессии, апрувы.

CREATE TABLE app_user (
  id              uuid PRIMARY KEY,
  username        text NOT NULL UNIQUE CHECK (username ~ '^[a-z0-9_.-]{3,32}$'),
  role            text NOT NULL CHECK (role IN ('owner','operator')),
  password_hash   text NOT NULL,                 -- argon2id
  totp_secret_enc text NOT NULL,                 -- AES-256-GCM, ключ вне БД
  totp_last_step  bigint NOT NULL DEFAULT 0,     -- защита от повторного использования кода
  failed_logins   int NOT NULL DEFAULT 0,
  locked_until    timestamptz,
  disabled        boolean NOT NULL DEFAULT false,
  created_at      timestamptz NOT NULL DEFAULT now()
);
-- Владелец ровно один.
CREATE UNIQUE INDEX one_owner ON app_user ((role)) WHERE role = 'owner';

CREATE TABLE session (
  token_hash text PRIMARY KEY,                   -- sha256 токена; сам токен только в cookie
  user_id    uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);

ALTER TABLE action ADD COLUMN device_ids text[] NOT NULL DEFAULT '{}';
ALTER TABLE action ADD COLUMN requires_totp boolean NOT NULL DEFAULT false;
ALTER TABLE action DROP CONSTRAINT action_status_check;
ALTER TABLE action ADD CONSTRAINT action_status_check
  CHECK (status IN ('awaiting_approval','queued','sent','done','failed','rejected','denied'));
ALTER TABLE action ALTER COLUMN status DROP DEFAULT;
ALTER TABLE action ADD COLUMN result jsonb;
ALTER TABLE action ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX action_queue_idx ON action (status, created_at);

CREATE TABLE approval (
  action_id  uuid PRIMARY KEY REFERENCES action(id),
  decided_by uuid NOT NULL REFERENCES app_user(id),
  decision   text NOT NULL CHECK (decision IN ('approved','rejected')),
  ts         timestamptz NOT NULL DEFAULT now()
);
