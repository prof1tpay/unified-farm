-- M3: APK-файлы для установки через Gate.
CREATE TABLE apk (
  sha256       text PRIMARY KEY CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  package      text NOT NULL,
  version_code bigint,
  version_name text,
  size         bigint NOT NULL,
  signature    text NOT NULL CHECK (signature IN ('v1','v2+','v1+v2+')),
  file_name    text NOT NULL,
  uploaded_by  uuid REFERENCES app_user(id),
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- Очередь по хосту: действие уходит агенту того хоста, к которому подключено первое целевое устройство.
CREATE INDEX action_status_created_idx ON action (status, created_at) WHERE status IN ('queued','sent');
