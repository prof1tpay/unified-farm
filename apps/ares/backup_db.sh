#!/bin/bash
# ============================================================
# ARES Database Backup
# ============================================================
# Делает pg_dump PostgreSQL, сжимает, хранит с ротацией.
# Запуск: вручную или через cron каждые 6 часов.
# ============================================================

set -euo pipefail

# --- Config ---
BASE_DIR="/root/tg-neuro-bot"
ENV_FILE="$BASE_DIR/.env"
BACKUP_DIR="$BASE_DIR/backups"
LOG_FILE="$BACKUP_DIR/backup.log"

# Ротация
KEEP_DAILY=7
KEEP_WEEKLY=4
KEEP_MONTHLY=3

# --- Prep ---
mkdir -p "$BACKUP_DIR"
mkdir -p "$BACKUP_DIR/daily" "$BACKUP_DIR/weekly" "$BACKUP_DIR/monthly"

log() {
    echo "$(date '+%Y-%m-%d %H:%M:%S') $*" | tee -a "$LOG_FILE"
}

fail() {
    log "ERROR: $*"
    exit 1
}

# --- Read DATABASE_URL ---
if [ ! -f "$ENV_FILE" ]; then
    fail ".env not found at $ENV_FILE"
fi

DATABASE_URL=$(grep -E "^DATABASE_URL=" "$ENV_FILE" | head -1 | cut -d'=' -f2-)

if [ -z "$DATABASE_URL" ]; then
    fail "DATABASE_URL not set in .env"
fi

log "=== BACKUP START ==="

# Маскируем пароль в логах
MASKED_URL=$(echo "$DATABASE_URL" | sed -E 's|://[^:]+:[^@]+@|://***:***@|')
log "Source: $MASKED_URL"

# --- Parse URL ---
URL="${DATABASE_URL#postgresql+asyncpg://}"
URL="${URL#postgresql://}"

CREDS="${URL%@*}"
HOSTPART="${URL#*@}"
DBNAME="${HOSTPART#*/}"
HOSTPART="${HOSTPART%/*}"
HOST="${HOSTPART%:*}"
PORT="${HOSTPART#*:}"

if [ "$PORT" = "$HOST" ]; then
    PORT=5432
fi

USER="${CREDS%:*}"
PASSWORD="${CREDS#*:}"

# URL-decode password
PASSWORD=$(printf '%b' "${PASSWORD//%/\\x}")

if [ -z "$DBNAME" ] || [ -z "$HOST" ] || [ -z "$USER" ]; then
    fail "Failed to parse DATABASE_URL"
fi

log "Host: $HOST:$PORT  DB: $DBNAME  User: $USER"

# --- Dump ---
TIMESTAMP=$(date +%Y%m%d_%H%M%S)
DAY_OF_WEEK=$(date +%u)
DAY_OF_MONTH=$(date +%d)

if [ "$DAY_OF_MONTH" = "01" ]; then
    FOLDER="$BACKUP_DIR/monthly"
elif [ "$DAY_OF_WEEK" = "7" ]; then
    FOLDER="$BACKUP_DIR/weekly"
else
    FOLDER="$BACKUP_DIR/daily"
fi

DUMP_FILE="$FOLDER/ares_backup_${TIMESTAMP}.sql.gz"

log "Dumping to: $DUMP_FILE"

# Run pg_dump
export PGPASSWORD="$PASSWORD"

pg_dump \
    --host="$HOST" \
    --port="$PORT" \
    --username="$USER" \
    --dbname="$DBNAME" \
    --no-owner \
    --no-privileges \
    --clean \
    --if-exists \
    | gzip -9 > "$DUMP_FILE"

unset PGPASSWORD

# --- Verify ---
if [ ! -f "$DUMP_FILE" ]; then
    fail "Dump file not created"
fi

SIZE=$(stat -c%s "$DUMP_FILE")

if [ "$SIZE" -lt 1024 ]; then
    fail "Dump too small ($SIZE bytes) — likely empty"
fi

if ! gzip -t "$DUMP_FILE" 2>/dev/null; then
    fail "Dump is corrupted (gzip -t failed)"
fi

SIZE_HUMAN=$(du -h "$DUMP_FILE" | cut -f1)
log "✅ Dump OK: $SIZE_HUMAN ($SIZE bytes)"

# --- Rotate ---
rotate() {
    local folder=$1
    local keep=$2
    local pattern=$3

    # Если папки нет — тихо выходим
    if [ ! -d "$folder" ]; then
        return 0
    fi

    cd "$folder" || return 0

    # Собираем файлы. Если glob не раскрылся — ls вернёт ошибку,
    # глушим её через || true
    local files
    files=$(ls -t $pattern 2>/dev/null || true)

    # Файлов нет — нечего ротировать
    if [ -z "$files" ]; then
        cd - > /dev/null
        return 0
    fi

    echo "$files" | tail -n +$((keep + 1)) | while read -r old; do
        if [ -n "$old" ]; then
            log "Rotating out: $old"
            rm -f "$old"
        fi
    done

    cd - > /dev/null
    return 0
}

rotate "$BACKUP_DIR/daily" "$KEEP_DAILY" "ares_backup_*.sql.gz"
rotate "$BACKUP_DIR/weekly" "$KEEP_WEEKLY" "ares_backup_*.sql.gz"
rotate "$BACKUP_DIR/monthly" "$KEEP_MONTHLY" "ares_backup_*.sql.gz"

log "=== BACKUP DONE ==="
exit 0
