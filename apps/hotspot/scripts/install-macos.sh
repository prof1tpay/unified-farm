#!/usr/bin/env bash
# Установка Phone Farm OS на macOS одной командой: ./scripts/install-macos.sh
# Всё нативно (без Docker, AR4): Postgres через Homebrew, сервисы под launchd.
set -euo pipefail
REPO="$(cd "$(dirname "$0")/.." && pwd)"
LOGS="$HOME/Library/Logs/PhoneFarmOS"
AGENTS="$HOME/Library/LaunchAgents"
SERVICES=(api agent web awake)

[ "$(uname)" = "Darwin" ] || { echo "Этот скрипт только для macOS"; exit 1; }
command -v brew >/dev/null || { echo "Нужен Homebrew: https://brew.sh"; exit 1; }

echo "→ Пакеты (node, pnpm, postgresql@16, android-platform-tools, age)"
brew list node >/dev/null 2>&1 || brew install node
brew list pnpm >/dev/null 2>&1 || brew install pnpm
brew list postgresql@16 >/dev/null 2>&1 || brew install postgresql@16
brew list --cask android-platform-tools >/dev/null 2>&1 || brew install --cask android-platform-tools
brew list age >/dev/null 2>&1 || brew install age   # ручное восстановление внешней копии бэкапа (age -d)
brew services start postgresql@16
PG_BIN="$(brew --prefix postgresql@16)/bin"

echo "→ scrcpy-server v5.0.1 (экран телефона). Версия закреплена: протокол сверен именно с ней"
SCRCPY_DIR="$HOME/Library/Application Support/PhoneFarmOS"
SCRCPY_FILE="$SCRCPY_DIR/scrcpy-server-v5.0.1"
SCRCPY_SHA256=764eb6f79811d5211fe9df341120882ba9994c7a61b897d7bf3fb662e53bc536
mkdir -p "$SCRCPY_DIR"
if ! echo "$SCRCPY_SHA256  $SCRCPY_FILE" | shasum -a 256 -c - >/dev/null 2>&1; then
  curl -fsSL -o "$SCRCPY_FILE" https://github.com/Genymobile/scrcpy/releases/download/v5.0.1/scrcpy-server-v5.0.1
  echo "$SCRCPY_SHA256  $SCRCPY_FILE" | shasum -a 256 -c - || { rm -f "$SCRCPY_FILE"; echo "SHA-256 scrcpy-server не совпал — прерываю"; exit 1; }
fi

echo "→ Секреты"
cd "$REPO"
./scripts/init-secrets.sh
setenv() { if grep -q "^$1=" .env; then sed -i.bak -e "s|^$1=.*|$1=$2|" .env && rm -f .env.bak; else echo "$1=$2" >> .env; fi; }
setenv PG_BIN "$PG_BIN"   # pg_dump/pg_restore для бэкапов: postgresql@16 из Homebrew не в PATH launchd

echo "→ База данных"
for i in {1..20}; do "$PG_BIN/pg_isready" -q && break; sleep 1; done
if ! "$PG_BIN/psql" -d postgres -tc "SELECT 1 FROM pg_roles WHERE rolname='pfo'" | grep -q 1; then
  # Пароль роли — случайный, только в .env (права 600). CREATEDB — для проверки восстановления бэкапа во временную базу.
  DBPASS="$(node -e 'console.log(require("crypto").randomBytes(24).toString("hex"))')"
  "$PG_BIN/psql" -d postgres -c "CREATE ROLE pfo LOGIN CREATEDB PASSWORD '$DBPASS'"
  setenv DATABASE_URL "postgres://pfo:$DBPASS@127.0.0.1:5432/pfo"
else
  "$PG_BIN/psql" -d postgres -c "ALTER ROLE pfo CREATEDB" >/dev/null
fi
"$PG_BIN/psql" -d postgres -tc "SELECT 1 FROM pg_database WHERE datname='pfo'" | grep -q 1 || "$PG_BIN/createdb" -O pfo pfo

echo "→ Сборка"
pnpm install --frozen-lockfile
pnpm build
set -a; source .env; set +a
pnpm migrate

echo "→ Владелец"
if ! "$PG_BIN/psql" "$DATABASE_URL" -tc "SELECT 1 FROM app_user WHERE role='owner'" | grep -q 1; then
  read -r -p "Логин владельца (латиница, 3–32 символа): " OWNER
  pnpm --filter @pfo/api create-owner "$OWNER"
fi

echo "→ launchd"
mkdir -p "$LOGS" "$AGENTS"
for s in "${SERVICES[@]}"; do
  plist="$AGENTS/com.phonefarmos.$s.plist"
  sed -e "s|__SERVICE__|$s|g" -e "s|__REPO__|$REPO|g" -e "s|__LOGS__|$LOGS|g" deploy/macos/service.plist.template > "$plist"
  launchctl bootout "gui/$(id -u)/com.phonefarmos.$s" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$plist"
done

echo "→ Проверка"
for i in {1..30}; do curl -fsS "http://127.0.0.1:${API_PORT:-7300}/health" >/dev/null 2>&1 && break; sleep 1; done
curl -fsS "http://127.0.0.1:${API_PORT:-7300}/health" && echo
echo "Готово. Интерфейс: http://127.0.0.1:7301  ·  Логи: $LOGS"
echo "Важно: держите Mac на питании; с закрытой крышкой — только с внешним монитором (AR5)."
