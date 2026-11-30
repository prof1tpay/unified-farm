"""Collector output (scout.collect_osint dict) -> list[OSEvidence].

Pure function over ALREADY COLLECTED data: no network, no collectors imported.
Never reads bio, names, ids, photos or message text. Dating/adult/gambling/
health-religion-politics platforms and breach NAMES are dropped (counted only).
"""
import re
from dataclasses import replace
from datetime import datetime, timezone

from ares_osint import normalize as N
from ares_osint.models import CONFIDENCE_TYPE, OSEvidence

RECENT_DAYS, AGING_DAYS = 30, 180
MAX_EVIDENCE = 300

# Reliability of a source for the KIND of fact it provides.
# Known limitations (collectors are not changed):
#  - holehe: scout parses "[x]" (rate limited) lines like "[+]" (used) -> LOW.
#  - sherlock / search-engine hits are false-positive prone -> LOW.
#  - phone: only the E.164 prefix is used (scout.check_phone cannot resolve
#    codes of 1 digit and mislabels others); calling code != residence -> MEDIUM.
SOURCE_RELIABILITY = {
    ("telegram_api", "username"): "HIGH",
    ("telegram_api", "email"): "MEDIUM",      # self-declared in a public bio
    ("telegram_api", "phone"): "MEDIUM",
    ("telegram_api", "geo"): "LOW",
    ("hibp", "breach_exposure"): "HIGH",
    ("phone_prefix", "geo"): "MEDIUM",
    ("holehe", "platform_presence"): "LOW",
    ("sherlock", "platform_presence"): "LOW",
    ("sherlock", "username"): "LOW",
    ("web_search", "platform_presence"): "LOW",
    ("web_search", "geo"): "LOW",
    ("web_search", "language"): "LOW",
}
CAVEATS = {"holehe": "parser_includes_rate_limited_results"}

_SENSITIVE = {
    "dating_adult": ("tinder", "bumble", "grindr", "hinge", "okcupid", "badoo", "dating", "adult", "porn",
                     "xxx", "onlyfans", "fansly", "chaturbate", "escort", "ashleymadison", "sex", "lgbt", "gay"),
    "gambling": ("caliente", "bet365", "betway", "1xbet", "betano", "pokerstars", "casino", "poker",
                 "betting", "gambl", "sportsbet", "williamhill"),
    "health_religion_politics": ("health", "medic", "church", "relig", "politic", "party", "therapy"),
}
_FB_LOCALES = {"es", "pt", "ru", "en", "fr", "de", "it", "uk"}


def sensitive_reason(name: str) -> str | None:
    n = (name or "").lower()
    for reason, kws in _SENSITIVE.items():
        if any(k in n for k in kws):
            return reason
    return None


def _dt(v):
    if isinstance(v, str):
        try:
            v = datetime.fromisoformat(v)
        except ValueError:
            return None
    if isinstance(v, datetime):
        return v if v.tzinfo else v.replace(tzinfo=timezone.utc)
    return None


def freshness(observed_at, now) -> str:
    o, n = _dt(observed_at), _dt(now)
    if o is None or n is None:
        return "UNKNOWN"
    days = (n - o).total_seconds() / 86400
    if days < 0:
        return "UNKNOWN"
    return "RECENT" if days <= RECENT_DAYS else "AGING" if days <= AGING_DAYS else "STALE"


def _platform_key(site: str) -> str:
    return re.sub(r"[^a-z0-9]+", "", (site or "").lower())


def build_evidence(osint_data, declared=None, observed_at=None, now=None):
    """Returns (list[OSEvidence], stats). `declared` = {"email","phone","username"} of the lead."""
    osint_data = osint_data if isinstance(osint_data, dict) else {}
    declared = declared if isinstance(declared, dict) else {}
    now = now or datetime.now(timezone.utc)
    obs = _dt(observed_at)
    obs_iso = obs.isoformat() if obs else None
    fr = freshness(obs, now)
    out: list[OSEvidence] = []
    dropped = {"dating_adult": 0, "gambling": 0, "health_religion_politics": 0, "breach_names": 0}

    def add(source, category, value_type, value, observed=True, **meta):
        rel = SOURCE_RELIABILITY.get((source, category), "UNKNOWN")
        meta.setdefault("family", source)      # independence unit (same underlying fact = same family)
        if source in CAVEATS:
            meta.setdefault("caveat", CAVEATS[source])
        out.append(OSEvidence(source, category, value_type, value, obs_iso if observed else None,
                              rel, fr if observed else "UNKNOWN", 0, CONFIDENCE_TYPE, meta))

    def platform(source, site, **meta):
        key = _platform_key(site)
        if not key:
            return
        reason = sensitive_reason(key)
        if reason:
            dropped[reason] += 1
            return
        add(source, "platform_presence", "platform", key, **meta)

    # declared identifiers of the lead (baseline for matching; no observation time)
    d_email = N.normalize_email(declared.get("email"))
    d_phone, d_phone_cc = N.normalize_phone(declared.get("phone"))
    d_user, d_plat = N.normalize_username(declared.get("username"), declared.get("platform") or "telegram")
    if d_email:
        add("declared", "email", "identifier", N.pseudonym("email", d_email), observed=False)
    if d_phone:
        add("declared", "phone", "identifier", N.pseudonym("phone", d_phone), observed=False)
    if d_user:
        add("declared", "username", "identifier", f"{d_plat}:{d_user}", observed=False)

    for svc in osint_data.get("email_services") or []:
        if isinstance(svc, str):
            platform("holehe", svc)

    breaches = osint_data.get("breaches")
    if isinstance(breaches, list) and breaches:
        dropped["breach_names"] = len(breaches)
        add("hibp", "breach_exposure", "count", str(len(breaches)))

    ph = osint_data.get("phone")
    if isinstance(ph, dict) and ph.get("phone"):
        _, cc = N.normalize_phone(ph.get("phone"))      # collector's own 'country' is ignored
        if cc:
            add("phone_prefix", "geo", "country", cc, family="phone_number")

    for hit in osint_data.get("username_profiles") or []:
        if isinstance(hit, dict) and hit.get("site"):
            platform("sherlock", hit["site"])
            if d_user and not sensitive_reason(_platform_key(hit["site"])):
                add("sherlock", "username", "identifier", f"{_platform_key(hit['site'])}:{d_user}")

    tg = osint_data.get("telegram_profile")
    if isinstance(tg, dict) and not tg.get("error"):      # only username/email/phone-in-bio are read
        u, _ = N.normalize_username(tg.get("username"), "telegram")
        if u:
            add("telegram_api", "username", "identifier", f"telegram:{u}")
        e = N.normalize_email(tg.get("email_in_bio"))
        if e:
            add("telegram_api", "email", "identifier", N.pseudonym("email", e))
        p, cc = N.normalize_phone(tg.get("phone_in_bio"))
        if p:
            add("telegram_api", "phone", "identifier", N.pseudonym("phone", p))
        if cc:
            add("telegram_api", "geo", "country", cc, derived_from="phone_in_bio", family="phone_number")
        lang = tg.get("lang_code")
        if isinstance(lang, str) and re.fullmatch(r"[a-z]{2}", lang.lower()):
            add("telegram_api", "language", "language", lang.lower())

    for key, name in (("linkedin_profile", "linkedin"), ("facebook_profile", "facebook"),
                      ("tinder_profile", "tinder")):
        p = osint_data.get(key)
        if not (isinstance(p, dict) and p.get("found")):
            continue
        platform("web_search", name)
        url = N.normalize_url(p.get("url"))
        host = (url or "").split("/")[2] if url else ""
        sub = host.split(".")[0] if host.count(".") >= 2 else ""
        if name == "linkedin" and N.normalize_country(sub):
            add("web_search", "geo", "country", sub.upper(), derived_from="linkedin_subdomain", family="linkedin_site")
        if name == "facebook" and sub in _FB_LOCALES:
            add("web_search", "language", "language", sub, derived_from="facebook_subdomain", family="facebook_site")

    truncated = max(0, len(out) - MAX_EVIDENCE)
    out = out[:MAX_EVIDENCE]
    # corroboration: OTHER independent families reporting the same (category, value)
    fams: dict[tuple, set] = {}
    for e in out:
        fams.setdefault((e.category, e.normalized_value), set()).add(e.metadata["family"])
    out = [replace(e, corroboration_count=len(fams[(e.category, e.normalized_value)]) - 1) for e in out]
    return out, {"dropped_sensitive": dropped, "truncated": truncated,
                 "sources_used": sorted({e.source for e in out})}
