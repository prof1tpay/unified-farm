-- M6: Шеф (Model Router, бюджет, советы, память) и Telegram.

CREATE TABLE setting (
  key        text PRIMARY KEY,
  value      jsonb NOT NULL,
  updated_by text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Каждый вызов LLM: модель, токены, стоимость, итог. Источник бюджета (алерт 80%, стоп 100%).
CREATE TABLE llm_call (
  id                uuid PRIMARY KEY,
  ts                timestamptz NOT NULL DEFAULT now(),
  task              text NOT NULL,
  provider          text NOT NULL,
  model             text NOT NULL,
  key_name          text NOT NULL,
  prompt_tokens     integer NOT NULL DEFAULT 0,
  completion_tokens integer NOT NULL DEFAULT 0,
  cost_usd          numeric(12,6) NOT NULL DEFAULT 0,
  latency_ms        integer NOT NULL DEFAULT 0,
  status            text NOT NULL CHECK (status IN ('ok','failed')),
  error             text
);
CREATE INDEX llm_call_ts_idx ON llm_call (ts);

-- Журнал советов (память, слой 2): ответ, ссылки на факты, предложенные действия и что с ними решил Gate.
CREATE TABLE advice (
  id               uuid PRIMARY KEY,
  ts               timestamptz NOT NULL DEFAULT now(),
  kind             text NOT NULL CHECK (kind IN ('chat','incident','summary')),
  channel          text NOT NULL DEFAULT 'ui' CHECK (channel IN ('ui','telegram','system')),
  user_id          uuid REFERENCES app_user(id) ON DELETE SET NULL,
  incident_id      uuid REFERENCES incident(id) ON DELETE SET NULL,
  question         text,
  text             text NOT NULL,
  evidence_refs    jsonb NOT NULL DEFAULT '[]',
  proposed_actions jsonb NOT NULL DEFAULT '[]',
  unsupported      boolean NOT NULL DEFAULT false,   -- утверждения без ссылок на данные
  ai               boolean NOT NULL DEFAULT true,    -- false: Шеф недоступен, только цифры из SQL
  model            text,
  cost_usd         numeric(12,6) NOT NULL DEFAULT 0,
  facts            jsonb
);
CREATE INDEX advice_kind_ts_idx ON advice (kind, ts DESC);

CREATE TABLE chat_message (
  id        bigserial PRIMARY KEY,
  thread    text NOT NULL,                -- ui:<user> или tg:<chat>
  role      text NOT NULL CHECK (role IN ('user','assistant')),
  text      text NOT NULL,
  advice_id uuid REFERENCES advice(id) ON DELETE SET NULL,
  ts        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX chat_message_thread_idx ON chat_message (thread, id DESC);

-- Заметки владельца (память, слой 3): «это нормально, не алерть».
CREATE TABLE chief_note (
  id         uuid PRIMARY KEY,
  device_id  text REFERENCES device(id) ON DELETE CASCADE,
  text       text NOT NULL CHECK (length(text) BETWEEN 1 AND 1000),
  created_by uuid REFERENCES app_user(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Telegram: отвечаем только привязанным чатам; привязка — одноразовым кодом из интерфейса.
CREATE TABLE telegram_chat (
  chat_id   bigint PRIMARY KEY,
  user_id   uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  title     text NOT NULL DEFAULT '',
  alerts    jsonb NOT NULL DEFAULT '{"incident_high":true,"incident_medium":true,"incident_low":false,"approvals":true,"summary":true,"budget":true,"emergency":true,"runbooks":false}',
  linked_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE telegram_link_code (
  code_hash  text PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  used_at    timestamptz
);
-- Очередь исходящих: сеть или Telegram недоступны — сообщения копятся и досылаются.
CREATE TABLE telegram_outbox (
  id          bigserial PRIMARY KEY,
  chat_id     bigint NOT NULL,
  kind        text NOT NULL,
  text        text NOT NULL,
  buttons     jsonb,
  created_at  timestamptz NOT NULL DEFAULT now(),
  next_try_at timestamptz NOT NULL DEFAULT now(),
  attempts    integer NOT NULL DEFAULT 0,
  sent_at     timestamptz,
  failed_at   timestamptz,
  last_error  text
);
CREATE INDEX telegram_outbox_pending_idx ON telegram_outbox (next_try_at) WHERE sent_at IS NULL AND failed_at IS NULL;

CREATE FUNCTION chief_retention() RETURNS integer AS $$
DECLARE n integer;
BEGIN
  DELETE FROM chat_message WHERE ts < now() - interval '30 days';
  DELETE FROM telegram_outbox WHERE created_at < now() - interval '30 days';
  DELETE FROM telegram_link_code WHERE expires_at < now() - interval '1 day';
  DELETE FROM llm_call WHERE ts < now() - interval '1 year';
  DELETE FROM advice WHERE ts < now() - interval '1 year';
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$ LANGUAGE plpgsql;
