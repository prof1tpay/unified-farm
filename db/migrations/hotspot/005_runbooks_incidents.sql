-- M4: наблюдаемые приложения, runbook-и, инциденты, аварийная остановка.

-- Какие приложения на телефоне должны быть запущены (упало — runbook перезапускает).
ALTER TABLE device ADD COLUMN watched_packages text[] NOT NULL DEFAULT '{}';
ALTER TABLE telemetry ADD COLUMN apps_missing text[];
-- adb на хосте отвечал в последнем heartbeat (false — один инцидент на хост, а не по телефону).
ALTER TABLE host ADD COLUMN adb_ok boolean NOT NULL DEFAULT true;

CREATE TABLE incident (
  id          uuid PRIMARY KEY,
  device_id   text REFERENCES device(id),
  host_id     text REFERENCES host(id),
  rule        text NOT NULL,
  severity    text NOT NULL CHECK (severity IN ('low','medium','high')),
  status      text NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
  title       text NOT NULL,
  -- Дубли склеиваются: пока инцидент открыт, тот же ключ увеличивает счётчик, а не плодит новый.
  dedup_key   text NOT NULL,
  occurrences integer NOT NULL DEFAULT 1,
  first_seen  timestamptz NOT NULL DEFAULT now(),
  last_seen   timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  resolved_by text,
  resolution  text,
  -- Досье: телеметрия на момент открытия, попытки runbook-ов, последние события, файлы (скриншот, logcat).
  dossier     jsonb NOT NULL DEFAULT '{}'
);
CREATE UNIQUE INDEX incident_open_dedup_idx ON incident (dedup_key) WHERE status = 'open';
CREATE INDEX incident_device_idx ON incident (device_id, status);
CREATE INDEX incident_status_idx ON incident (status, last_seen DESC);

-- Запуск runbook-а: попытки с паузами, итог. Ключ — что чиним (reconnect:<device>, app:<device>:<pkg>, reboot:<device>).
CREATE TABLE runbook_run (
  id          uuid PRIMARY KEY,
  key         text NOT NULL,
  runbook     text NOT NULL,
  device_id   text NOT NULL REFERENCES device(id),
  status      text NOT NULL DEFAULT 'running' CHECK (status IN ('running','succeeded','escalated','cancelled')),
  reason      text NOT NULL,
  attempts    jsonb NOT NULL DEFAULT '[]',
  next_at     timestamptz NOT NULL DEFAULT now(),
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  incident_id uuid REFERENCES incident(id)
);
CREATE UNIQUE INDEX runbook_running_key_idx ON runbook_run (key) WHERE status = 'running';
CREATE INDEX runbook_key_started_idx ON runbook_run (key, started_at DESC);

-- Аварийная остановка по пунктам. Включить может любой человек, выключить — только Owner.
CREATE TABLE kill_switch (
  name       text PRIMARY KEY CHECK (name IN ('all','automation','ai','scripts','streams')),
  active     boolean NOT NULL DEFAULT false,
  changed_by text,
  changed_at timestamptz NOT NULL DEFAULT now(),
  reason     text
);
INSERT INTO kill_switch(name) VALUES ('all'),('automation'),('ai'),('scripts'),('streams');

-- Инциденты: 30 дней после закрытия (Blueprint F), затем удаляются вместе с запусками runbook-ов.
CREATE FUNCTION incident_retention() RETURNS integer AS $$
DECLARE n integer;
BEGIN
  DELETE FROM runbook_run WHERE finished_at < now() - interval '30 days';
  UPDATE runbook_run SET incident_id = NULL WHERE incident_id IN (SELECT id FROM incident WHERE status='resolved' AND resolved_at < now() - interval '30 days');
  DELETE FROM incident WHERE status = 'resolved' AND resolved_at < now() - interval '30 days';
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$ LANGUAGE plpgsql;
