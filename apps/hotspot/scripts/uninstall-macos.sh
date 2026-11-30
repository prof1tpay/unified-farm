#!/usr/bin/env bash
# Останавливает и убирает сервисы launchd. База данных и .env НЕ удаляются.
set -euo pipefail
for s in api agent web awake; do
  launchctl bootout "gui/$(id -u)/com.phonefarmos.$s" 2>/dev/null || true
  rm -f "$HOME/Library/LaunchAgents/com.phonefarmos.$s.plist"
done
echo "Сервисы остановлены. Данные сохранены."
