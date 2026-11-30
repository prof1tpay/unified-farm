"""OSINTProfile: one structured, PII-minimised view over already-collected OSINT.

Input: scout.collect_osint() result (+ the lead's declared identifiers).
Takes no message text and no credentials; reads only whitelisted collector
fields (see evidence.py). No network, no LLM, no inference about the person.
"""
from datetime import datetime, timezone

from ares_osint import entity_resolution as R
from ares_osint import evidence as E
from ares_osint.models import CONFIDENCE_TYPE, OSINTProfile

PROFILE_VERSION = "osint-profile-1"
KNOWN_LIMITATIONS = (
    "holehe_results_include_rate_limited_lines",      # scout parses '[x]' like '[+]'
    "check_phone_cannot_resolve_one_digit_calling_codes",
    "phoneinfoga_not_an_active_collector",
    "search_engine_hits_not_verified_to_match_the_lead",
    "no_collector_provides_explicit_professional_data",
    "no_collector_provides_language_except_site_locale_hints",
)


def build_profile(osint_data, declared=None, observed_at=None, now=None) -> OSINTProfile:
    now = now or datetime.now(timezone.utc)
    ev, stats = E.build_evidence(osint_data, declared, observed_at, now)
    res = R.resolve(ev)
    geo, lang = res["geo"], R.resolve_language(ev)

    presence = [e for e in ev if e.category == "platform_presence"]
    platforms = sorted({e.normalized_value for e in presence})
    breach = next((int(e.normalized_value) for e in ev if e.category == "breach_exposure"), 0)
    fresh: dict[str, int] = {}
    for e in ev:
        fresh[e.freshness] = fresh.get(e.freshness, 0) + 1

    return OSINTProfile(
        identity={**res["identity"], "signals": res["signals"],
                  "identifier_types_matched": res["identifier_types_matched"],
                  "confidence_type": CONFIDENCE_TYPE,
                  "note": "consistency of found links; not the probability that a person owns an account"},
        geo={"country": geo["country"], "region": None, "source_count": geo["source_count"],
             "consistency": geo["consistency"], "conflicting_values": geo["conflicting_values"],
             "sources": geo["sources"]},
        language={"languages": lang["languages"], "source_count": lang["source_count"],
                  "consistency": lang["consistency"], "sources": lang["sources"]},
        professional_context={"explicit_items": [], "available": False,
                              "note": "only explicitly provided public data; no occupation inference"},
        public_context={"platform_presence": platforms, "account_count": len(platforms),
                        "source_count": len({e.source for e in presence}),
                        "breach_record_count": breach,
                        "only_low_reliability_sources": bool(presence) and all(e.source_reliability == "LOW" for e in presence)},
        consistency={"overall": res["identity"]["overall_consistency"], "geo": geo["consistency"],
                     "language": lang["consistency"]},
        evidence=[e.to_dict() for e in ev],
        metadata={"generated_at": now.isoformat(), "profile_version": PROFILE_VERSION,
                  "sources_used": stats["sources_used"], "observed_at": E._dt(observed_at).isoformat() if E._dt(observed_at) else None,
                  "freshness": dict(sorted(fresh.items())), "dropped_sensitive": stats["dropped_sensitive"],
                  "truncated_evidence": stats["truncated"], "known_limitations": list(KNOWN_LIMITATIONS),
                  "confidence_type": CONFIDENCE_TYPE},
    )
