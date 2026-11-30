-- M8: замеры памяти агента для приёмки «72 часа без утечек памяти». Раз в 5 минут на хост, хранятся 30 дней.
CREATE TABLE host_sample (
  host_id   text NOT NULL REFERENCES host(id),
  ts        timestamptz NOT NULL DEFAULT now(),
  rss_mb    real NOT NULL,
  heap_mb   real NOT NULL,
  uptime_s  integer NOT NULL
);
CREATE INDEX host_sample_idx ON host_sample (host_id, ts DESC);
