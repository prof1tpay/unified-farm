#!/usr/bin/env bash
# Секреты системы.
#  - .env (токен агента, публичный ключ Gate) создаётся, если его нет; существующий не трогаем.
#  - Ключи (vault-key, master-key, gate-private-key): на macOS — в Keychain пользователя (служба PhoneFarmOS),
#    в .env их нет. На Linux (разработка, CI) — в .env.
# Повторный запуск безопасен: существующие ключи не перезаписываются (иначе зашифрованные данные станут нечитаемыми).
set -euo pipefail
cd "$(dirname "$0")/.."
SERVICE=PhoneFarmOS
gen32() { node -e 'console.log(require("crypto").randomBytes(32).toString("base64"))'; }
genpair() { node -e 'const {generateKeyPairSync}=require("crypto");const k=generateKeyPairSync("ed25519");console.log(k.privateKey.export({format:"der",type:"pkcs8"}).toString("base64")+" "+k.publicKey.export({format:"der",type:"spki"}).toString("base64"))'; }
setenv() { # setenv KEY VALUE — заменить строку KEY= в .env
  if grep -q "^$1=" .env; then sed -i.bak -e "s|^$1=.*|$1=$2|" .env && rm -f .env.bak; else echo "$1=$2" >> .env; fi
}

created_env=0
if [ ! -f .env ]; then
  cp .env.example .env
  chmod 600 .env
  setenv AGENT_TOKEN "$(node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))')"
  created_env=1
fi

if [ "$(uname)" = "Darwin" ]; then
  have() { security find-generic-password -s "$SERVICE" -a "$1" >/dev/null 2>&1; }
  put() { security add-generic-password -U -s "$SERVICE" -a "$1" -w "$2" -T /usr/bin/security >/dev/null; }
  have master-key || put master-key "$(gen32)"
  have vault-key || put vault-key "$(gen32)"
  if ! have gate-private-key; then
    pair=$(genpair); put gate-private-key "${pair% *}"; setenv GATE_PUBLIC_KEY "${pair#* }"
  fi
  # Ключи из .env (если были) больше не нужны: они в Keychain.
  for k in MASTER_KEY VAULT_KEY GATE_PRIVATE_KEY; do setenv "$k" ""; done
  echo "Ключи в Keychain (служба $SERVICE). В .env их нет."
else
  grep -q "^MASTER_KEY=." .env || setenv MASTER_KEY "$(gen32)"
  grep -q "^VAULT_KEY=." .env || setenv VAULT_KEY "$(gen32)"
  if ! grep -q "^GATE_PRIVATE_KEY=." .env; then pair=$(genpair); setenv GATE_PRIVATE_KEY "${pair% *}"; setenv GATE_PUBLIC_KEY "${pair#* }"; fi
  echo "Linux: ключи в .env (только для разработки)."
fi
[ "$created_env" = 1 ] && echo ".env создан (права 600)" || true
