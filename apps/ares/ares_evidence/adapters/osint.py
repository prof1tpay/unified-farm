"""OSINT 2.0 evidence -> canonical Evidence. Works on ALREADY COLLECTED OSEvidence objects or their
to_dict() form (ares_osint.profile.evidence). No collectors, no network, no new inference.

Mapped:  platform_presence, breach_exposure -> OSINT_SIGNAL
         geo, language                      -> CLIENT_FACT (source stays osint; metadata keeps caveats)
Skipped: source "declared" (the lead's own identifiers, a baseline not an observation);
email/phone/username identifiers (PII-bearing, not needed); sensitive platform names (defence in
depth over build_evidence); unknown categories. OSINT produces no stage -> stage is always UNKNOWN.
confidence None: OSINT only has confidence_type (a label). reliability None: it is categorical
(HIGH/MEDIUM/LOW), no numeric mapping is invented; it is kept in metadata.source_reliability.
source_id = the existing collector name (OSEvidence.source).
"""
from typing import Any, Iterable, Mapping

from ares_contracts.stages import Stage
from ares_evidence.adapters.base import AdapterResult, Collector, as_int, failed, parse_dt
from ares_evidence.contracts import EVIDENCE_CONTRACT_VERSION, EvidenceSource, EvidenceType, Provenance
from ares_osint.evidence import sensitive_reason

_TYPE = {"platform_presence": EvidenceType.OSINT_SIGNAL, "breach_exposure": EvidenceType.OSINT_SIGNAL,
         "geo": EvidenceType.CLIENT_FACT, "language": EvidenceType.CLIENT_FACT}
_PII_CATEGORIES = {"email", "phone", "username"}


def _as_dict(e: Any) -> dict | None:
    if isinstance(e, Mapping):
        return dict(e)
    to = getattr(e, "to_dict", None)
    if callable(to):
        d = to()
        return dict(d) if isinstance(d, Mapping) else None
    return None


def adapt_osint_evidence(items: Iterable, *, chat_id, created_at, message_id=None) -> AdapterResult:
    try:
        return _adapt(items, chat_id, created_at, message_id)
    except Exception as e:  # fail-safe
        return failed(e)


def _adapt(items, chat_id, created_at, message_id) -> AdapterResult:
    c = Collector()
    cid, ts = as_int(chat_id), parse_dt(created_at)
    if cid is None:
        c.skip("osint", "missing_chat_id")
        return c.result()
    if ts is None:
        c.skip("osint", "missing_or_naive_created_at")
        return c.result()
    if isinstance(items, (str, bytes, Mapping)) or not hasattr(items, "__iter__"):
        c.skip("osint", "not_an_iterable_of_evidence")
        return c.result()
    mid = as_int(message_id)
    for i, raw in enumerate(items):
        d = _as_dict(raw)
        if d is None:
            c.skip(f"item[{i}]", "unreadable")
            continue
        src, cat, val = d.get("source"), d.get("category"), d.get("normalized_value")
        what = f"item[{i}]:{src}/{cat}"
        if src == "declared":
            c.skip(what, "declared_baseline_not_an_observation")
        elif cat in _PII_CATEGORIES:
            c.skip(what, "identifier_pii_not_needed")
        elif cat not in _TYPE:
            c.skip(what, "unknown_category")
        elif not isinstance(src, str) or not src.strip() or not isinstance(val, str) or not val:
            c.skip(what, "missing_source_or_value")
        elif cat == "platform_presence" and sensitive_reason(val):
            c.skip(what, "sensitive_dropped")
        else:
            meta = d.get("metadata") if isinstance(d.get("metadata"), Mapping) else {}
            c.add(what, evidence_id=f"osint:c{cid}:{src}:{cat}:{i}", chat_id=cid, message_id=mid,
                  created_at=ts, source=EvidenceSource.OSINT, evidence_type=_TYPE[cat],
                  value={"category": cat, "value_type": d.get("value_type"), "value": val},
                  confidence=None, reliability=None, observed_at=parse_dt(d.get("observed_at")),
                  stage=Stage.UNKNOWN, provenance=Provenance(EvidenceSource.OSINT, src),
                  metadata={"source_reliability": d.get("source_reliability"),
                            "freshness": d.get("freshness"),
                            "corroboration_count": d.get("corroboration_count"),
                            "confidence_type": d.get("evidence_confidence"),
                            "family": meta.get("family"), "caveat": meta.get("caveat"),
                            "derived_from": meta.get("derived_from")},
                  contract_version=EVIDENCE_CONTRACT_VERSION)
    return c.result()
