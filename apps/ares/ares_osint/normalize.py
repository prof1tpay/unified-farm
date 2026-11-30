"""Deterministic normalisers. No network, no fuzzy matching, no guessing."""
import hashlib
import re
from urllib.parse import parse_qsl, urlencode, urlsplit

_EMAIL_RE = re.compile(r"^[a-z0-9._%+\-]+@[a-z0-9](?:[a-z0-9\-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9\-]*[a-z0-9])?)*\.[a-z]{2,}$")
_TRACKING = ("utm_", "fbclid", "gclid", "igshid", "mc_", "ref", "ref_src", "source", "si", "feature")

# Calling codes that map to exactly ONE country. Ambiguous/shared codes
# (+1 NANP, +7 RU/KZ, +44 incl. crown dependencies, ...) are intentionally
# absent: the country is then left unknown instead of guessed.
_CALLING = {
    "52": "MX", "57": "CO", "51": "PE", "593": "EC", "55": "BR", "54": "AR", "56": "CL",
    "58": "VE", "591": "BO", "595": "PY", "598": "UY", "502": "GT", "503": "SV", "504": "HN",
    "505": "NI", "506": "CR", "507": "PA", "34": "ES", "49": "DE", "33": "FR", "39": "IT",
    "351": "PT", "380": "UA", "375": "BY", "998": "UZ", "90": "TR", "48": "PL", "31": "NL",
}
_ISO2 = {
    "MX", "CO", "PE", "EC", "BR", "AR", "CL", "VE", "BO", "PY", "UY", "GT", "SV", "HN", "NI", "CR",
    "PA", "DO", "CU", "PR", "ES", "US", "CA", "GB", "DE", "FR", "IT", "PT", "RU", "UA", "BY", "KZ",
    "UZ", "TR", "PL", "NL",
}
_PLATFORM_PREFIXES = {
    "telegram": ("https://t.me/", "http://t.me/", "t.me/", "telegram.me/", "@"),
    "instagram": ("https://instagram.com/", "https://www.instagram.com/", "instagram.com/", "@"),
    "twitter": ("https://twitter.com/", "https://x.com/", "twitter.com/", "x.com/", "@"),
}


def pseudonym(kind: str, value: str) -> str:
    """Stable, non-reversible token so equality can be tested without storing PII."""
    return "h:" + hashlib.sha256(f"{kind}|{value}".encode()).hexdigest()[:12]


def normalize_email(raw) -> str | None:
    if not isinstance(raw, str):
        return None
    e = raw.strip().lower()
    return e if _EMAIL_RE.match(e) else None


def normalize_phone(raw) -> tuple[str | None, str | None]:
    """Returns (E.164-like canonical, ISO country or None). Country is set ONLY
    when the number carries an explicit '+'/'00' country code that is unambiguous."""
    if not isinstance(raw, str):
        return None, None
    s = raw.strip()
    explicit = s.startswith("+") or s.startswith("00")
    digits = re.sub(r"\D", "", s)
    if s.startswith("00"):
        digits = digits[2:]
    if not (7 <= len(digits) <= 15):
        return None, None
    if not explicit:
        return digits, None            # no country evidence -> do not guess
    country = next((_CALLING[digits[:n]] for n in (3, 2) if digits[:n] in _CALLING), None)
    return "+" + digits, country


def normalize_username(raw, platform: str | None = None) -> tuple[str | None, str | None]:
    """Returns (handle, platform). Strips platform prefixes; lowercases (all supported
    platforms treat handles case-insensitively). Platform is kept separately."""
    if not isinstance(raw, str):
        return None, platform
    s = raw.strip()
    plat = (platform or "").lower() or None
    low = s.lower()
    for p, prefixes in _PLATFORM_PREFIXES.items():
        for pre in prefixes:
            if low.startswith(pre) and (pre != "@" or plat in (None, p)):
                s = s[len(pre):]
                plat = plat or (p if pre != "@" else None)
                break
        else:
            continue
        break
    s = s.split("?")[0].split("/")[0].strip().lstrip("@").lower()
    return (s if re.fullmatch(r"[a-z0-9_.\-]{2,64}", s) else None), plat


def normalize_url(raw) -> str | None:
    if not isinstance(raw, str) or not raw.strip():
        return None
    s = raw.strip()
    if "://" not in s:
        s = "https://" + s
    try:
        u = urlsplit(s)
    except ValueError:
        return None
    host = (u.hostname or "").lower()
    if not host or "." not in host:
        return None
    if host.startswith("www."):
        host = host[4:]
    q = [(k, v) for k, v in parse_qsl(u.query, keep_blank_values=True)
         if not any(k.lower() == t or k.lower().startswith(t) for t in _TRACKING if t.endswith("_")) and k.lower() not in _TRACKING]
    path = u.path.rstrip("/")
    return f"https://{host}{path}" + (("?" + urlencode(sorted(q))) if q else "")


def normalize_country(raw) -> str | None:
    if not isinstance(raw, str):
        return None
    c = raw.strip().upper()
    return c if c in _ISO2 else None       # '??' and unknown values -> None
