"""ares_osint -> ares_shadow adapter (interface only, NOT wired anywhere).

Turns an enriched client_state into a compact, PII-free evidence dict that a
future ShadowConversationAnalysis / Decision Evidence step can consume.
Does not import ares_shadow and changes no existing analyzer or scoring.
"""

ADAPTER_VERSION = "osint-shadow-adapter-1"


def to_shadow_evidence(enriched_client_state) -> dict | None:
    ctx = (enriched_client_state or {}).get("osint_context") if isinstance(enriched_client_state, dict) else None
    if not isinstance(ctx, dict):
        return None
    return {
        "version": ADAPTER_VERSION,
        "geo_consistency": ctx.get("geo_consistency"),
        "language_consistency": ctx.get("language_consistency"),
        "identity_consistency": ctx.get("identity_consistency"),
        "public_context_available": bool(ctx.get("public_context_available")),
        "context_mismatch_fields": sorted({m.get("field") for m in ctx.get("context_mismatches") or []}),
        "confidence_type": ctx.get("confidence_type"),
    }
