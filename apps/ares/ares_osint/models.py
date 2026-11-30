"""Typed structures of OSINT 2.0. Contain NO raw message text, bios, names,
tokens or credentials. Email/phone are only ever stored pseudonymised."""
from dataclasses import asdict, dataclass, field
from typing import Any

CONFIDENCE_TYPE = "rule_based_evidence"   # NOT a probability, NOT a trained model


@dataclass(frozen=True)
class OSEvidence:
    source: str                    # holehe | sherlock | hibp | telegram_api | phone_prefix | web_search | declared
    category: str                  # email | phone | username | platform_presence | geo | language | breach_exposure
    value_type: str                # e.g. identifier | platform | country | language | count
    normalized_value: str          # pseudonymised token for email/phone, plain for handles/platforms/ISO codes
    observed_at: str | None        # ISO timestamp of collection, or None
    source_reliability: str        # HIGH | MEDIUM | LOW | UNKNOWN
    freshness: str                 # RECENT | AGING | STALE | UNKNOWN
    corroboration_count: int = 0   # OTHER distinct sources with the same (category, value)
    evidence_confidence: str = CONFIDENCE_TYPE
    metadata: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict:
        return asdict(self)


@dataclass(frozen=True)
class EntityCandidate:
    entity_type: str               # email | phone | username
    normalized_value: str          # pseudonymised for email/phone
    sources: tuple[str, ...]
    matches: int                   # exact-match signals supporting this identifier
    consistency: str               # HIGH | MEDIUM | LOW | UNKNOWN
    confidence_type: str = CONFIDENCE_TYPE

    def to_dict(self) -> dict:
        d = asdict(self)
        d["sources"] = list(self.sources)
        return d


@dataclass
class OSINTProfile:
    identity: dict = field(default_factory=dict)
    geo: dict = field(default_factory=dict)
    language: dict = field(default_factory=dict)
    professional_context: dict = field(default_factory=dict)
    public_context: dict = field(default_factory=dict)
    consistency: dict = field(default_factory=dict)
    evidence: list = field(default_factory=list)
    metadata: dict = field(default_factory=dict)

    def to_dict(self) -> dict:
        return asdict(self)
