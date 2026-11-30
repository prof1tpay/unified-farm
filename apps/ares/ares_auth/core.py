"""Auth primitives + AuthService. State lives in the existing `bot_state` key/value table (no new tables). Stdlib only (TOTP per RFC 6238).
The env ADMIN_PASSWORD keeps working until the password is changed/reset for the first time; after that the scrypt hash in bot_state wins."""
import base64
import hashlib
import hmac
import json
import secrets
import struct
import time
from typing import Optional
from urllib.parse import quote

K_PW, K_TOTP, K_PENDING, K_LAST, K_REC, K_RESET = ("auth.pw_hash", "auth.totp_secret", "auth.totp_pending", "auth.totp_last_step", "auth.recovery", "auth.reset")
MIN_PASSWORD = 10
RESET_TTL = 900
RECOVERY_COUNT = 8
CODE_LOGIN_MAX_FAILS = 5      # code-only login has no password in front of it: lock it after 5 wrong codes in 15 min (global, not per IP)
CODE_LOGIN_WINDOW = 900
ISSUER = "ARES"


class AuthError(Exception):
    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


def hash_password(pw: str) -> str:
    salt = secrets.token_bytes(16)
    dk = hashlib.scrypt(pw.encode(), salt=salt, n=2 ** 14, r=8, p=1, dklen=32)
    return "scrypt$%s$%s" % (base64.b64encode(salt).decode(), base64.b64encode(dk).decode())


def verify_hash(pw: str, stored: str) -> bool:
    try:
        _, s, h = stored.split("$")
        dk = hashlib.scrypt(pw.encode(), salt=base64.b64decode(s), n=2 ** 14, r=8, p=1, dklen=32)
        return hmac.compare_digest(dk, base64.b64decode(h))
    except Exception:
        return False


def totp_at(secret_b32: str, step: int, digits: int = 6) -> str:
    key = base64.b32decode(secret_b32, casefold=True)
    mac = hmac.new(key, struct.pack(">Q", step), hashlib.sha1).digest()
    o = mac[-1] & 15
    return str((struct.unpack(">I", mac[o:o + 4])[0] & 0x7FFFFFFF) % 10 ** digits).zfill(digits)


def totp_match(secret_b32: str, code: str, last_step: int = 0, now: Optional[float] = None) -> Optional[int]:
    """Returns the matched time step (window +-1) or None. A step <= last_step is a replay and rejected."""
    code = "".join(ch for ch in (code or "") if ch.isdigit())
    if len(code) != 6:
        return None
    cur = int((now if now is not None else time.time()) // 30)
    for step in (cur - 1, cur, cur + 1):
        if step > last_step and hmac.compare_digest(totp_at(secret_b32, step), code):
            return step
    return None


def new_totp_secret() -> str:
    return base64.b32encode(secrets.token_bytes(20)).decode().rstrip("=")


def otpauth_uri(secret: str, account: str = "admin") -> str:
    return "otpauth://totp/%s:%s?secret=%s&issuer=%s&algorithm=SHA1&digits=6&period=30" % (ISSUER, quote(account), secret, ISSUER)


def qr_svg(data: str) -> Optional[str]:
    try:
        import io
        import qrcode
        import qrcode.image.svg as qs
        buf = io.BytesIO()
        qrcode.make(data, image_factory=qs.SvgPathImage, box_size=10, border=2).save(buf)
        return buf.getvalue().decode()
    except Exception:
        return None  # setup then falls back to manual key entry; never a fake QR


def _norm_code(c: str) -> str:
    return "".join(ch for ch in (c or "").lower() if ch.isalnum())


def _h(c: str) -> str:
    return hashlib.sha256(_norm_code(c).encode()).hexdigest()


def new_recovery_codes(n: int = RECOVERY_COUNT) -> list:
    out = []
    for _ in range(n):
        raw = secrets.token_hex(5)  # 40 bits
        out.append(raw[:5] + "-" + raw[5:])
    return out


def policy_check(pw: str) -> None:
    if len(pw) < MIN_PASSWORD:
        raise AuthError("password_too_short")
    if len(pw) > 128:
        raise AuthError("password_too_long")


SLOT_TOTP, SLOT_PENDING = "ADMIN_TOTP", "ADMIN_TOTP_PENDING"  # bind the ciphertext to its purpose (ares_secrets.crypto binds slot+version)


class AuthService:
    """`box` is ares_secrets.crypto.SecretBox (the existing ARES secret infrastructure, master key ARES_SECRET_MASTER_KEY).
    TOTP secrets are stored ONLY encrypted; without a usable master key setup is refused and an existing secret cannot be read (fail closed, no plaintext fallback)."""

    def __init__(self, session_factory, state_model, env_password: str, session_model=None, now=time.time, box=None):
        self.sf, self.M, self.env_pw, self.S, self.now, self.box = session_factory, state_model, env_password or "", session_model, now, box

    def code_login_allowed(self) -> bool:
        now = self.now()
        self._code_fails = [t for t in getattr(self, "_code_fails", []) if now - t < CODE_LOGIN_WINDOW]
        return len(self._code_fails) < CODE_LOGIN_MAX_FAILS

    def code_login_failed(self) -> None:
        self._code_fails = getattr(self, "_code_fails", []) + [self.now()]

    def code_login_ok(self) -> None:
        self._code_fails = []

    def _enc(self, slot: str, secret: str) -> str:
        if self.box is None or not self.box.available:
            raise AuthError("master_key_unavailable")
        return self.box.encrypt(slot, 1, secret)

    def _dec(self, slot: str, token: Optional[str]) -> Optional[str]:
        return self.box.decrypt(slot, 1, token) if (self.box is not None and token) else None

    async def _get(self, db, key):
        row = await db.get(self.M, key)
        return row.value if row and row.value else None

    async def _set(self, db, key, value):
        row = await db.get(self.M, key)
        if value is None:
            if row:
                await db.delete(row)
        elif row:
            row.value = value
        else:
            db.add(self.M(key=key, value=value))

    async def totp_enabled(self) -> bool:
        async with self.sf() as db:
            return bool(await self._get(db, K_TOTP))

    async def check_password(self, pw: str) -> bool:
        async with self.sf() as db:
            stored = await self._get(db, K_PW)
        if stored:
            return verify_hash(pw, stored)
        return bool(self.env_pw) and hmac.compare_digest(pw.encode(), self.env_pw.encode())

    async def verify_second_factor(self, code: str) -> bool:
        """TOTP code (replay-protected) or a single-use recovery code. True when the second factor is satisfied or not enabled."""
        async with self.sf() as db:
            token = await self._get(db, K_TOTP)
            if not token:
                return True
            secret = self._dec(SLOT_TOTP, token)
            if secret is None:  # master key missing/changed: fail closed (operator: scripts/ares_admin_reset.py --disable-totp)
                return False
            step = totp_match(secret, code, int(await self._get(db, K_LAST) or 0), self.now())
            if step:
                await self._set(db, K_LAST, str(step))
                await db.commit()
                return True
            return await self._use_recovery(db, code)

    async def _use_recovery(self, db, code) -> bool:
        if len(_norm_code(code)) != 10:
            return False
        hashes = json.loads(await self._get(db, K_REC) or "[]")
        h = _h(code)
        hit = next((x for x in hashes if hmac.compare_digest(x, h)), None)
        if not hit:
            return False
        hashes.remove(hit)
        await self._set(db, K_REC, json.dumps(hashes))
        await db.commit()
        return True

    async def recovery_left(self) -> int:
        async with self.sf() as db:
            return len(json.loads(await self._get(db, K_REC) or "[]"))

    async def _revoke_sessions(self, db, keep_hash=None):
        if self.S is not None:
            q = self.S.__table__.delete()
            if keep_hash:
                q = q.where(self.S.token_hash != keep_hash)
            await db.execute(q)

    async def change_password(self, current: str, new: str, keep_hash=None) -> None:
        if not await self.check_password(current):
            raise AuthError("wrong_current_password")
        policy_check(new)
        if new == current:
            raise AuthError("password_unchanged")
        async with self.sf() as db:
            await self._set(db, K_PW, hash_password(new))
            await self._revoke_sessions(db, keep_hash)
            await db.commit()

    async def totp_begin(self) -> dict:
        async with self.sf() as db:
            if await self._get(db, K_TOTP):
                raise AuthError("already_enabled")
            secret = new_totp_secret()
            await self._set(db, K_PENDING, self._enc(SLOT_PENDING, secret))
            await db.commit()
        uri = otpauth_uri(secret)
        return {"secret": secret, "otpauth_uri": uri, "qr_svg": qr_svg(uri)}

    async def totp_confirm(self, code: str) -> list:
        async with self.sf() as db:
            ptoken = await self._get(db, K_PENDING)
            if not ptoken:
                raise AuthError("setup_not_started")
            pending = self._dec(SLOT_PENDING, ptoken)
            if pending is None:
                raise AuthError("master_key_unavailable")
            step = totp_match(pending, code, 0, self.now())
            if not step:
                raise AuthError("invalid_code")
            codes = new_recovery_codes()
            await self._set(db, K_TOTP, self._enc(SLOT_TOTP, pending))
            await self._set(db, K_PENDING, None)
            await self._set(db, K_LAST, str(step))
            await self._set(db, K_REC, json.dumps([_h(c) for c in codes]))
            await db.commit()
        return codes

    async def totp_disable(self, password: str, code: str) -> None:
        if not await self.check_password(password):
            raise AuthError("wrong_current_password")
        if not await self.verify_second_factor(code):
            raise AuthError("invalid_code")
        async with self.sf() as db:
            for k in (K_TOTP, K_PENDING, K_LAST, K_REC):
                await self._set(db, k, None)
            await db.commit()

    async def reset_issue(self) -> str:
        """Operator-side (server shell): one-time token, 15 min, stored hashed."""
        tok = secrets.token_urlsafe(18)
        async with self.sf() as db:
            await self._set(db, K_RESET, json.dumps({"h": _h(tok), "exp": self.now() + RESET_TTL}))
            await db.commit()
        return tok

    async def reset_complete(self, code: str, new: str) -> None:
        policy_check(new)
        async with self.sf() as db:
            ok = False
            raw = await self._get(db, K_RESET)
            if raw:
                r = json.loads(raw)
                if r["exp"] >= self.now() and hmac.compare_digest(r["h"], _h(code)):
                    await self._set(db, K_RESET, None)
                    ok = True
            if not ok and await self._get(db, K_TOTP):
                ok = await self._use_recovery(db, code)
            if not ok:
                raise AuthError("invalid_reset_code")
            await self._set(db, K_PW, hash_password(new))
            await self._revoke_sessions(db)
            await db.commit()
