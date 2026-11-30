-- M0: базовые сущности. Остальное (account, secret, approval, incident, advice...) — в своих вехах.

CREATE TABLE host (
  id            text PRIMARY KEY,
  name          text NOT NULL,
  os            text NOT NULL,
  agent_version text NOT NULL,
  last_seen     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE device (
  id         text PRIMARY KEY,               -- внутренний id
  serial     text NOT NULL UNIQUE,           -- adb serial
  host_id    text NOT NULL REFERENCES host(id),
  name       text,                           -- задаёт пользователь
  tags       text[] NOT NULL DEFAULT '{}',
  model      text,
  android    text,
  state      text NOT NULL DEFAULT 'discovered'
             CHECK (state IN ('discovered','unauthorized','pending_enroll','online','degraded','offline','incident','maintenance','retired')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Журнал событий: только добавление. Удаление разрешено только процедуре ретенции.
CREATE TABLE event (
  id      bigserial PRIMARY KEY,
  ts      timestamptz NOT NULL DEFAULT now(),
  actor   text NOT NULL,      -- 'owner:u1', 'chief', 'runbook:reconnect', 'agent:host1'
  type    text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}',
  is_audit boolean NOT NULL DEFAULT false   -- аудит хранится 1 год, остальное 30 дней
);
CREATE INDEX event_ts_idx ON event (ts);

CREATE FUNCTION event_append_only() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'event is append-only';
  END IF;
  IF current_setting('pfo.retention', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'event rows can only be deleted by retention';
  END IF;
  RETURN OLD;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER event_append_only BEFORE UPDATE OR DELETE ON event
  FOR EACH ROW EXECUTE FUNCTION event_append_only();

CREATE FUNCTION run_retention() RETURNS integer AS $$
DECLARE n integer;
BEGIN
  PERFORM set_config('pfo.retention', 'on', true);
  DELETE FROM event
   WHERE (NOT is_audit AND ts < now() - interval '30 days')
      OR (is_audit AND ts < now() - interval '1 year');
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$ LANGUAGE plpgsql;

-- Действия, прошедшие через Gate (и отклонённые тоже — для аудита).
CREATE TABLE action (
  id        uuid PRIMARY KEY,
  type      text NOT NULL,
  device_id text,
  params    jsonb NOT NULL,
  actor     text NOT NULL,
  decision  text NOT NULL CHECK (decision IN ('allow','needs_approval','deny')),
  reason    text NOT NULL,
  status    text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','done','failed','rejected')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX action_rate_idx ON action (type, device_id, created_at);
