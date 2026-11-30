"""Client State enrichment: adds contextual OSINT evidence under
client_state["osint_context"]. Pure: returns a NEW dict, never mutates the
input, never changes or overwrites any existing production fact.

Comparison against production values is only done when the production value is
INDEPENDENT of OSINT. In particular client_state.identity.region (and the
language_layer geo with source 'osint') is derived from OSINT phone data, so it
is treated as non-independent -> consistency UNKNOWN instead of circular HIGH.
"""
import copy

from ares_osint import normalize as N
from ares_osint.models import CONFIDENCE_TYPE, OSINTProfile

NAMESPACE = "osint_context"
ENRICHER = "ares_osint"
NON_INDEPENDENT = {"osint", "osint_signals", "phone", "phone_prefix", "language_layer_osint", None, ""}


def context_from_client_state(cs: dict) -> dict:
    """Production values + where they came from. Only explicit fields are read."""
    cs = cs if isinstance(cs, dict) else {}
    lang = cs.get("language")
    geo = cs.get("geo")
    ctx = {"language": lang, "language_source": cs.get("language_source", "production"),
           "geo": geo, "geo_source": cs.get("geo_source")}
    if geo is None:
        region = (cs.get("identity") or {}).get("region")
        ctx["geo"], ctx["geo_source"] = region, "osint_signals"     # derived from OSINT: not independent
    return ctx


def _lang(v):
    return v.strip().lower().replace("_", "-").split("-")[0] if isinstance(v, str) and v.strip() else None


def _compare(client_value, source, resolved: dict, value_key: str) -> str:
    if client_value is None or source in NON_INDEPENDENT:
        return "UNKNOWN"
    cons = resolved.get("consistency", "UNKNOWN")
    if cons == "UNKNOWN":
        return "UNKNOWN"
    if cons == "CONFLICTING":
        return "CONFLICTING"
    osint_value = resolved.get(value_key)
    if isinstance(osint_value, list):
        osint_value = osint_value[0] if osint_value else None
    return cons if osint_value == client_value else "DIFFERENT"


def detect_context_mismatches(profile: OSINTProfile, ctx: dict) -> list:
    """CONTEXT_MISMATCH only when >=2 independent OSINT families consistently say
    something different from an independent production value. Not a statement
    about the person or their motives."""
    out = []
    checks = (("language", _lang(ctx.get("language")), ctx.get("language_source"),
               {"consistency": profile.language.get("consistency"),
                "v": (profile.language.get("languages") or [None])[0], "sources": profile.language.get("sources", [])}),
              ("geo", N.normalize_country(ctx.get("geo")), ctx.get("geo_source"),
               {"consistency": profile.geo.get("consistency"), "v": profile.geo.get("country"),
                "sources": profile.geo.get("sources", [])}))
    for field, client_value, src, r in checks:
        if client_value is None or src in NON_INDEPENDENT:
            continue
        if r["consistency"] == "HIGH" and r["v"] and r["v"] != client_value:
            out.append({"type": "CONTEXT_MISMATCH", "field": field, "client_value": client_value,
                        "osint_value": r["v"], "sources": list(r["sources"]),
                        "source_count": len(r["sources"]), "confidence_type": CONFIDENCE_TYPE})
    return out


def build_osint_context(profile: OSINTProfile, ctx: dict) -> dict:
    lang = {"consistency": profile.language.get("consistency"),
            "languages": profile.language.get("languages", [])}
    return {
        "geo_consistency": _compare(N.normalize_country(ctx.get("geo")), ctx.get("geo_source"),
                                    {"consistency": profile.geo.get("consistency"), "country": profile.geo.get("country")}, "country"),
        "language_consistency": _compare(_lang(ctx.get("language")), ctx.get("language_source"), lang, "languages"),
        "identity_consistency": profile.identity.get("overall_consistency", "UNKNOWN"),
        "public_context_available": profile.public_context.get("account_count", 0) > 0,
        "osint_geo_country": profile.geo.get("country"),
        "context_mismatches": detect_context_mismatches(profile, ctx),
        "confidence_type": CONFIDENCE_TYPE,
    }


def enrich_client_state(client_state: dict, profile: OSINTProfile, context: dict | None = None) -> dict:
    base = copy.deepcopy(client_state) if isinstance(client_state, dict) else {}
    ctx = context if context is not None else context_from_client_state(base)
    new = build_osint_context(profile, ctx)
    meta = {"source": ENRICHER, "profile_version": profile.metadata.get("profile_version"),
            "generated_at": profile.metadata.get("generated_at")}
    existing = base.get(NAMESPACE)
    if not isinstance(existing, dict):
        existing = {}
    merged = dict(existing)
    prov = {k: list(v) for k, v in (existing.get("provenance") or {}).items()}
    conflicts = list(existing.get("conflicts") or [])
    for k, v in new.items():
        if k not in existing:
            merged[k] = v
            prov.setdefault(k, []).append({**meta, "action": "set"})
        elif existing[k] == v:
            prov.setdefault(k, []).append({**meta, "action": "confirmed"})
        else:                                           # never overwrite: keep existing, record the alternative
            conflicts.append({"field": k, "kept": existing[k], "proposed": v, **meta})
            prov.setdefault(k, []).append({**meta, "action": "conflict_kept_existing"})
    merged["provenance"] = prov
    merged["conflicts"] = conflicts
    base[NAMESPACE] = merged
    return base
