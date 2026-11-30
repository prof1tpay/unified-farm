"""Which evidence can refer to the same entity — deterministic, transparent.

Signals (+1 each, reported by name):
  email_exact        declared email == email from a NON-declared source
  phone_exact        declared phone == phone from a NON-declared source
  username_platform  same exact handle on the same platform from a NON-declared source
  multi_source       the same identifier reported by >= 2 independent NON-declared families
  geo_consistent     >= 2 independent families agree on a country and none disagrees
Never used: photos, names, age, appearance, bio text, private data, sensitive traits.

The result describes consistency of FOUND LINKS. It is NOT the probability
that a person owns an account (confidence_type = rule_based_evidence).
"""
from ares_osint.models import CONFIDENCE_TYPE, EntityCandidate

IDENT = ("email", "phone", "username")
_LEVEL = ("UNKNOWN", "LOW", "MEDIUM", "HIGH")
_REL = {"HIGH": 3, "MEDIUM": 2, "LOW": 1, "UNKNOWN": 0}


def _fam(e) -> str:
    return e.metadata.get("family", e.source)


def _group(evidence, category):
    by: dict[str, list] = {}
    for e in evidence:
        if e.category == category:
            by.setdefault(e.normalized_value, []).append(e)
    return by


def _candidate(kind, evidence):
    """Per-identifier consistency + its candidates."""
    by = _group(evidence, kind)
    declared_vals = {v for v, es in by.items() if any(e.source == "declared" for e in es)}
    cands, matched, multi, best, mfams = [], False, False, "UNKNOWN", set()
    other_vals = [v for v, es in by.items() if any(e.source != "declared" for e in es)]
    for v, es in sorted(by.items()):
        ext = [e for e in es if e.source != "declared"]
        ext_fams = {_fam(e) for e in ext}
        is_decl = v in declared_vals
        exact = is_decl and bool(ext)
        level = "UNKNOWN"
        if exact:
            top = max(_REL[e.source_reliability] for e in ext)
            level = "HIGH" if len(ext_fams) >= 2 and top >= 2 else "MEDIUM" if top >= 2 else "LOW"
        if kind == "username" and level == "HIGH":
            level = "MEDIUM"          # a handle alone is never strong identity evidence
        matched |= exact
        if exact:
            mfams |= ext_fams
        multi |= len(ext_fams) >= 2
        if _LEVEL.index(level) > _LEVEL.index(best):
            best = level
        cands.append(EntityCandidate(kind, v, tuple(sorted({e.source for e in es})),
                                     1 if exact else 0, level, CONFIDENCE_TYPE))
    if best == "UNKNOWN" and declared_vals and any(v not in declared_vals for v in other_vals):
        best = "LOW"          # a different identifier of the same type was observed: no link found
    return cands, best, matched, multi, mfams


def _resolve_single(evidence, category) -> dict:
    """Agreement of independent families on ONE value of a category (geo/language)."""
    by: dict[str, set] = {}
    rel: dict[str, int] = {}
    for e in evidence:
        if e.category == category:
            by.setdefault(e.normalized_value, set()).add(_fam(e))
            rel[e.normalized_value] = max(rel.get(e.normalized_value, 0), _REL[e.source_reliability])
    if not by:
        return {"value": None, "source_count": 0, "consistency": "UNKNOWN", "conflicting_values": [], "sources": []}
    if len(by) > 1:
        fams = set().union(*by.values())
        return {"value": None, "source_count": len(fams), "consistency": "CONFLICTING",
                "conflicting_values": sorted(by), "sources": sorted(fams)}
    (v, fams), = by.items()
    cons = "HIGH" if len(fams) >= 2 else "MEDIUM" if rel[v] >= 2 else "LOW"
    return {"value": v, "source_count": len(fams), "consistency": cons,
            "conflicting_values": [], "sources": sorted(fams)}


def resolve_geo(evidence) -> dict:
    r = _resolve_single(evidence, "geo")
    return {"country": r["value"], "source_count": r["source_count"], "consistency": r["consistency"],
            "conflicting_values": r["conflicting_values"], "sources": r["sources"]}


def resolve_language(evidence) -> dict:
    r = _resolve_single(evidence, "language")
    langs = [r["value"]] if r["value"] else list(r["conflicting_values"])
    return {"languages": langs, "source_count": r["source_count"], "consistency": r["consistency"],
            "sources": r["sources"]}


def resolve(evidence) -> dict:
    evidence = list(evidence)
    cands, per, points, matched_types, match_fams = [], {}, [], 0, set()
    for kind in IDENT:
        c, level, matched, multi, mfams = _candidate(kind, evidence)
        match_fams |= mfams
        cands += c
        per[f"{kind}_consistency"] = level
        if matched:
            matched_types += 1
            points.append({"email": "email_exact", "phone": "phone_exact",
                           "username": "username_platform"}[kind])
        if multi:
            points.append(f"multi_source:{kind}")
    geo = resolve_geo(evidence)
    if geo["consistency"] == "HIGH":
        points.append("geo_consistent")
    n = len(points)
    if n == 0:
        comparable = any(per[k] != "UNKNOWN" for k in per)
        overall = "LOW" if comparable else "UNKNOWN"
    elif matched_types == 0:
        overall = "LOW"                              # e.g. geo alone is not identity
    elif n >= 3 and matched_types >= 2 and len(match_fams) >= 2:
        overall = "HIGH"          # needs 2 identifier types AND 2 independent source families
    elif n >= 2:
        overall = "MEDIUM"
    else:
        overall = "LOW"                              # single weak match
    if geo["consistency"] == "CONFLICTING" and overall == "HIGH":
        overall = "MEDIUM"
    return {
        "candidates": cands,
        "identity": {**per, "overall_consistency": overall},
        "signals": points,
        "identifier_types_matched": matched_types,
        "matching_source_families": sorted(match_fams),
        "geo": geo,
        "confidence_type": CONFIDENCE_TYPE,
    }
