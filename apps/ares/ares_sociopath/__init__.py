"""Optional Sociopath (codeGROOVE-dev/sociopath, Apache-2.0) adapter: CLI JSON -> ARES Evidence.

Disabled by default (ARES_SOCIOPATH_ENABLED=false). Never installs anything, never uses browser cookies, never writes
to Client State / Lead Score / decisions. Does not import ares_shadow or ares_osint (no cycles, existing OSINT untouched).
"""
from ares_sociopath.adapter import (ADAPTER_VERSION, binary_path, collect, enabled, parse_output,
                                          to_evidence, to_refs)

__all__ = ["ADAPTER_VERSION", "binary_path", "collect", "enabled", "parse_output", "to_evidence", "to_refs"]
