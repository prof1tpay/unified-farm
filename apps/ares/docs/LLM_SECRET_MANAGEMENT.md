# LLM secret management (admin-managed API keys) — phase 1: storage + panel, nothing connected

**Status:** `ares_secrets/` stores PRIMARY / SECONDARY / EMERGENCY LLM API keys **encrypted**, with an admin API and a panel section (AI / LLM page). **No real key exists, no network
call is made, the LLM router is not connected, and the existing LLM path (`LLM_API_KEY` from `.env`) is untouched.** The migration is written but **not applied**; without a master key every
write and read is disabled.

## Architecture
```
Admin panel (AI / LLM) ──► /api/settings/llm/keys (require_admin) ──► SecretService ──► llm_secrets (ciphertext) + llm_secret_audit
                                                                          │
future:  LLM Router ──► get_secret_for_runtime(slot) ──────────────────────┘   (never .env)
```
Three separate paths, by design: `set_secret()` (value in, metadata out), `get_secret_metadata()` (masked metadata only), `get_secret_for_runtime()` (the **only** decrypting path; returns a
`SecretValue` whose repr/str/format are masked and which cannot be pickled, copied or JSON-serialised). The router later depends on the `LLMSecretProvider` protocol, not on `.env`.

## Encryption and the master key
`cryptography` (already a project dependency, 3.4.8) **Fernet** (AES-128-CBC + HMAC-SHA256, authenticated); no home-made crypto. The payload is `{slot, version, key}`, so a ciphertext copied to
another slot or version does not decrypt. The **master key lives outside the database**: `ARES_SECRET_MASTER_KEY` (a Fernet key; generate with
`python3 -c "from ares_secrets.crypto import generate_master_key as g; print(g())"`). Optional `ARES_SECRET_MASTER_KEY_PREVIOUS` (comma-separated, decrypt-only) supports master-key rotation.
Missing or invalid master key ⇒ the service does not fail: `writes_enabled=false`, writes are rejected (`master_key_unavailable`), runtime reads return nothing, **no plaintext fallback**.
The master key must not be committed, logged, stored in the DB or the panel. Keep it in the service environment / secret manager; back it up separately — losing it makes stored keys unreadable (re-enter them).

## Storage
`llm_secrets` (one row per key **version**: `secret_id, slot, version, provider, key_slot, encrypted_value, masked, status, created_at, updated_at, last_tested_at, last_test_result`) and
`llm_secret_audit`. Statuses: `ACTIVE`, `DISABLED` (reversible, ciphertext kept, no runtime access), `REVOKED` (rotated away; terminal; ciphertext erased), `DELETED` (admin delete; terminal;
ciphertext erased). One ACTIVE row per slot (partial unique index). PostgreSQL triggers: audit is immutable; secrets are never deleted, revoked/deleted is terminal, erased ciphertext cannot return.
Migration: `python3 -m ares_secrets.migration` (dry-run) · `--apply` · `--rollback [--apply]`. Never implicit.

## Rotation
Setting a key on a configured slot creates version N+1 as ACTIVE and, **in the same transaction**, revokes the previous version and erases its ciphertext (so the old value is cryptographically
unavailable, not just flagged). Versions only grow, even if a value is reused. A failed rotation (bad format, no master key) changes nothing and the current key keeps working.

## Admin permissions
Every route depends on the panel's existing `require_admin` (session token); anonymous or invalid token ⇒ 401 before any logic. The panel has a single admin role, so "admin" is the actor
recorded in audit. Responses are `Cache-Control: no-store`; request bodies are parsed manually and capped (2 KB) so a submitted key is never echoed in an error.

## Masking
The API returns only a stored masked form: `••••••••••••` plus the last 4 characters **only when the key is ≥ 24 characters** (shorter keys get no suffix). The full key is never returned,
never put in browser storage / cookies / the DOM, and the password field is cleared as soon as the request is sent.

## Audit
`KEY_CREATED, KEY_UPDATED, KEY_DELETED, KEY_TESTED, KEY_ACTIVATED, KEY_DISABLED` with timestamp, actor, slot, provider, success and a safe reason code (and key version). Written in the same
transaction as the change; failures are audited too; mirrored into the panel's existing `audit_log`. Logs contain only operation / slot / outcome. No value or ciphertext in logs, audit,
errors or tracebacks (checked by tests, including AST rules: no logging of secret-named variables, no `logger.exception`, no `exc_info`).

## Test connection
Dry-run only. `test_provider_credentials(slot, provider, secret, dry_run=True)` returns `NOT_CONFIGURED` (no active key) or `DRY_RUN` / `CONFIGURATION_ONLY`; `VALID` / `INVALID` /
`UNAVAILABLE` exist for a future provider-specific check (with `dry_run=False` it currently returns `UNAVAILABLE`). No HTTP call, no provider SDK, no network.

## Future LLM Router integration (not done)
The router should call `await secret_service.get_secret_for_runtime(Slot.X)` per request (a `SecretValue`; call `.reveal()` only when building the auth header; never log or store it) and treat `None` as
"slot has no key". Wiring needs one reviewed adapter in the LLM call path and the three router flags (`LLM_ROUTER_ENABLED`, `LLM_FAILOVER_ENABLED`, `LLM_DRY_RUN=false`) — each an explicit decision.

## Incident / revocation procedure
1. Suspected leak of a provider key: revoke it at the **provider** first. 2. In the panel DISABLE (instant, reversible) or DELETE the slot (crypto-erase); or rotate with a fresh key.
3. Review `llm_secret_audit` for unexpected operations and `audit_logs` / access logs for the admin session. 4. Suspected leak of the **master key**: generate a new one, set it as
`ARES_SECRET_MASTER_KEY` with the old one in `ARES_SECRET_MASTER_KEY_PREVIOUS`, restart, re-enter every key (rotation re-encrypts under the new key), then drop the old key; also rotate the keys at
the provider, since ciphertext copies taken earlier remain decryptable with the old master key. 5. Rotate the admin password if the admin session may be compromised.
