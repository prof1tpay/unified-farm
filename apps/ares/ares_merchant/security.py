"""Password hashing and tokens. Stdlib only (PBKDF2), no extra deps."""
from __future__ import annotations

import hashlib
import hmac
import secrets

_PBKDF2_ITERS = 240_000


def hash_password(password: str) -> str:
    salt = secrets.token_hex(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode(), salt.encode(), _PBKDF2_ITERS).hex()
    return f"pbkdf2${salt}${digest}"


def verify_password(password: str, stored: str) -> bool:
    try:
        _algo, salt, digest = stored.split("$")
        candidate = hashlib.pbkdf2_hmac("sha256", password.encode(), salt.encode(), _PBKDF2_ITERS).hex()
        return hmac.compare_digest(candidate, digest)
    except Exception:
        return False


def new_token() -> str:
    return secrets.token_hex(32)


def new_api_key() -> str:
    return f"mk_live_{secrets.token_hex(16)}"


def new_postback_secret() -> str:
    return f"ps_{secrets.token_hex(16)}"


def sha256_hex(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()
