-- M8: журнал бэкапов. Каждая попытка — строка: ежедневная копия, внешняя зашифрованная, проверка восстановления.
-- По нему же планировщик решает, пора ли, а интерфейс и pfo doctor показывают, когда было последнее удачное.
CREATE TABLE backup_run (
  id          uuid PRIMARY KEY,
  kind        text NOT NULL CHECK (kind IN ('daily', 'external', 'restore_check')),
  trigger     text NOT NULL DEFAULT 'schedule' CHECK (trigger IN ('schedule', 'manual')),
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  ok          boolean,
  file        text,
  size_bytes  bigint,
  sha256      text,
  details     jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX backup_run_kind_idx ON backup_run (kind, started_at DESC);
