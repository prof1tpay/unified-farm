-- M2: реестр устройств, группы, телеметрия.

ALTER TABLE device ADD COLUMN adb_state        text;
ALTER TABLE device ADD COLUMN last_seen        timestamptz;            -- последний heartbeat, где устройство было в adb
ALTER TABLE device ADD COLUMN enrolled_at      timestamptz;
ALTER TABLE device ADD COLUMN state_reason     text NOT NULL DEFAULT '';
ALTER TABLE device ADD COLUMN state_changed_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX device_host_idx ON device (host_id);
CREATE INDEX device_tags_idx ON device USING gin (tags);
-- Два действующих телефона с одним именем — путаница в алертах и у Шефа. Выведенные из эксплуатации имя освобождают.
CREATE UNIQUE INDEX device_name_idx ON device (lower(name)) WHERE name IS NOT NULL AND state <> 'retired';

-- Хост замолчал (агент не шлёт heartbeat): когда это заметили. NULL = на связи.
ALTER TABLE host ADD COLUMN silent_since timestamptz;

CREATE TABLE device_group (
  id         uuid PRIMARY KEY,
  name       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX device_group_name_idx ON device_group (lower(name));

CREATE TABLE device_group_member (
  device_id text NOT NULL REFERENCES device(id) ON DELETE CASCADE,
  group_id  uuid NOT NULL REFERENCES device_group(id) ON DELETE CASCADE,
  PRIMARY KEY (device_id, group_id)
);
CREATE INDEX device_group_member_group_idx ON device_group_member (group_id);

-- Сырые замеры: партиции по дням (UTC), 30 дней. polled — какие группы опрашивали; NULL в опрошенной = «нет данных».
CREATE TABLE telemetry (
  device_id    text NOT NULL REFERENCES device(id),
  ts           timestamptz NOT NULL DEFAULT now(),
  polled       text[] NOT NULL,
  battery_pct  smallint,
  charging     boolean,
  temp_c       real,
  net          text,
  mem_free_mb  integer,
  disk_free_mb integer
) PARTITION BY RANGE (ts);
CREATE INDEX telemetry_device_ts_idx ON telemetry (device_id, ts DESC);

-- После 30 дней остаются часовые агрегаты.
CREATE TABLE telemetry_hourly (
  device_id     text NOT NULL REFERENCES device(id),
  hour          timestamptz NOT NULL,
  samples       integer NOT NULL,
  battery_avg   real,
  battery_min   smallint,
  temp_max      real,
  mem_free_min  integer,
  disk_free_min integer,
  net_none      integer NOT NULL DEFAULT 0,   -- сколько замеров «нет сети»
  PRIMARY KEY (device_id, hour)
);

-- Партиции на вчера, сегодня и N дней вперёд. Идемпотентно: API зовёт при старте и раз в час.
CREATE FUNCTION telemetry_ensure_partitions(days_ahead integer DEFAULT 3) RETURNS integer AS $$
DECLARE d date; created integer := 0; name text;
BEGIN
  FOR d IN SELECT generate_series((now() AT TIME ZONE 'UTC')::date - 1, (now() AT TIME ZONE 'UTC')::date + days_ahead, interval '1 day')::date LOOP
    name := 'telemetry_p' || to_char(d, 'YYYYMMDD');
    IF to_regclass(name) IS NULL THEN
      EXECUTE format('CREATE TABLE %I PARTITION OF telemetry FOR VALUES FROM (%L) TO (%L)',
        name, (d::timestamp AT TIME ZONE 'UTC'), ((d + 1)::timestamp AT TIME ZONE 'UTC'));
      created := created + 1;
    END IF;
  END LOOP;
  RETURN created;
END $$ LANGUAGE plpgsql;

-- Партиции старше keep_days: сначала сворачиваем в часовые агрегаты, затем удаляем партицию целиком.
CREATE FUNCTION telemetry_retention(keep_days integer DEFAULT 30) RETURNS integer AS $$
DECLARE r record; dropped integer := 0;
BEGIN
  FOR r IN
    SELECT c.relname AS name
      FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid JOIN pg_class p ON p.oid = i.inhparent
     WHERE p.relname = 'telemetry' AND c.relname ~ '^telemetry_p\d{8}$'
       AND to_date(substr(c.relname, 12), 'YYYYMMDD') < (now() AT TIME ZONE 'UTC')::date - keep_days
  LOOP
    EXECUTE format($q$
      INSERT INTO telemetry_hourly (device_id, hour, samples, battery_avg, battery_min, temp_max, mem_free_min, disk_free_min, net_none)
      SELECT device_id, date_trunc('hour', ts), count(*), avg(battery_pct), min(battery_pct), max(temp_c),
             min(mem_free_mb), min(disk_free_mb), count(*) FILTER (WHERE net = 'none')
        FROM %I GROUP BY device_id, date_trunc('hour', ts)
      ON CONFLICT (device_id, hour) DO NOTHING $q$, r.name);
    EXECUTE format('DROP TABLE %I', r.name);
    dropped := dropped + 1;
  END LOOP;
  RETURN dropped;
END $$ LANGUAGE plpgsql;

SELECT telemetry_ensure_partitions();
