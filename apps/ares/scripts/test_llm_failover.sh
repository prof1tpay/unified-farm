#!/usr/bin/env bash
# Safe dry-run of the LLM key-slot failover logic: simulated provider only, no real keys, no network, no Telegram, no DB.
# Runs with a scrubbed environment so that no production secret can be read even by accident.
set -euo pipefail
cd "$(dirname "$0")/.."
exec env -i PATH="$PATH" HOME="${HOME:-/tmp}" LLM_DRY_RUN=true python3 -m ares_llm_router.simulator "$@"
