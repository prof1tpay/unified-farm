#!/usr/bin/env bash
# Запуск одного сервиса с переменными из .env. Вызывается launchd.
set -euo pipefail
cd "$(dirname "$0")/.."
set -a; [ -f .env ] && source .env; set +a
case "${1:-}" in
  api)   exec node apps/api/dist/main.js ;;
  agent) exec node apps/agent/dist/main.js ;;
  web)   exec pnpm --filter @pfo/web start ;;
  awake) exec /usr/bin/caffeinate -s ;;   # не даёт Mac уснуть при питании от сети (AR5)
  *) echo "usage: run-service.sh api|agent|web|awake" >&2; exit 2 ;;
esac
