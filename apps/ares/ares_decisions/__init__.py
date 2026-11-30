"""ARES Decision Ledger (phase 1): append-only record of what production did per message.
Observer only. Disabled unless ARES_DECISION_LEDGER_ENABLED is true. No DDL at import."""
from ares_decisions.contract import UNKNOWN, ProductionDecision
from ares_decisions.recorder import ledger_enabled, record_production_decision

__all__ = ["UNKNOWN", "ProductionDecision", "ledger_enabled", "record_production_decision"]
