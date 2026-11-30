import copy
import json
import unittest
from datetime import datetime, timedelta, timezone

from ares_osint import evidence as E
from ares_osint import state_enrichment as SE
from ares_osint.profile import build_profile
from ares_osint.shadow_adapter import to_shadow_evidence
from tests.ares_osint.test_evidence import DECL, RAW

NOW = datetime(2026, 10, 2, tzinfo=timezone.utc)
OBS = NOW - timedelta(days=3)


def prof(raw=RAW):
    return build_profile(raw, DECL, OBS, NOW)


# synthetic collector output where two independent families consistently indicate ES / pt
RAW_ES = {"phone": {"phone": "+34 600 123 456"},
          "linkedin_profile": {"found": True, "url": "https://es.linkedin.com/in/x"}}
CS = {"stage": "PAYMENT", "language": "es", "language_source": "language_layer_text",
      "geo": "MX", "geo_source": "attribution", "identity": {"region": "MX", "name": "Juan"}}


class TestEnrichment(unittest.TestCase):
    def test_13_enrichment_namespace(self):
        out = SE.enrich_client_state(CS, prof())
        c = out["osint_context"]
        self.assertEqual(c["geo_consistency"], "HIGH")             # independent geo 'attribution' == OSINT MX x2 families
        self.assertEqual(c["language_consistency"], "LOW")         # es agreed by 1 LOW family
        self.assertEqual(c["identity_consistency"], "MEDIUM")
        self.assertTrue(c["public_context_available"])
        self.assertEqual(c["confidence_type"], "rule_based_evidence")
        self.assertEqual(c["context_mismatches"], [])
        self.assertEqual(c["provenance"]["geo_consistency"][0]["source"], "ares_osint")
        self.assertEqual(c["provenance"]["geo_consistency"][0]["action"], "set")

    def test_14_existing_facts_not_overwritten(self):
        before = copy.deepcopy(CS)
        out = SE.enrich_client_state(CS, prof())
        self.assertEqual(CS, before)                               # input not mutated
        for k, v in before.items():
            self.assertEqual(out[k], v)                            # every production fact intact
        self.assertEqual(set(out) - set(before), {"osint_context"})
        # existing osint_context: kept, merged with provenance, conflicts recorded
        cs2 = {**CS, "osint_context": {"geo_consistency": "LOW", "identity_consistency": "MEDIUM", "custom": 1}}
        o2 = SE.enrich_client_state(cs2, prof())["osint_context"]
        self.assertEqual(o2["geo_consistency"], "LOW")             # not overwritten
        self.assertEqual(o2["custom"], 1)
        self.assertEqual(o2["conflicts"][0]["field"], "geo_consistency")
        self.assertEqual(o2["conflicts"][0]["proposed"], "HIGH")
        self.assertEqual(o2["provenance"]["identity_consistency"][-1]["action"], "confirmed")
        self.assertEqual(o2["language_consistency"], "LOW")        # new field added

    def test_circular_production_geo_is_not_independent(self):
        cs = {"identity": {"region": "MX"}}                        # build_client_state style: from osint_signals
        c = SE.enrich_client_state(cs, prof())["osint_context"]
        self.assertEqual(c["geo_consistency"], "UNKNOWN")
        self.assertEqual(c["language_consistency"], "UNKNOWN")
        self.assertEqual(c["context_mismatches"], [])

    def test_15_context_mismatch(self):
        raw = {"phone": {"phone": "+34 600 123 456"}, "linkedin_profile": {"found": True, "url": "https://es.linkedin.com/in/x"}}
        out = SE.enrich_client_state(CS, build_profile(raw, None, OBS, NOW))["osint_context"]
        m = out["context_mismatches"]
        self.assertEqual(len(m), 1)
        self.assertEqual((m[0]["type"], m[0]["field"], m[0]["client_value"], m[0]["osint_value"]),
                         ("CONTEXT_MISMATCH", "geo", "MX", "ES"))
        self.assertEqual(set(m[0]["sources"]), {"phone_number", "linkedin_site"})
        self.assertEqual(m[0]["confidence_type"], "rule_based_evidence")
        self.assertEqual(out["geo_consistency"], "DIFFERENT")
        blob = json.dumps(m).lower()
        import re
        for w in ("lie", "lies", "lying", "liar", "fraud", "motive", "mentir"):
            self.assertIsNone(re.search(rf"\b{w}\b", blob), w)
        # single source only -> no mismatch
        one = build_profile({"phone": {"phone": "+34 600 123 456"}}, None, OBS, NOW)
        self.assertEqual(SE.enrich_client_state(CS, one)["osint_context"]["context_mismatches"], [])
        # OSINT sources disagree with each other -> CONFLICTING, no mismatch claim
        conf = build_profile({"phone": {"phone": "+34 600 123 456"}, "linkedin_profile": {"found": True, "url": "https://mx.linkedin.com/in/x"}}, None, OBS, NOW)
        o = SE.enrich_client_state(CS, conf)["osint_context"]
        self.assertEqual((o["geo_consistency"], o["context_mismatches"]), ("CONFLICTING", []))

    def test_language_mismatch_with_two_families(self):
        p = prof()
        p.language.update(languages=["pt"], consistency="HIGH", sources=["facebook_site", "telegram_lang"], source_count=2)
        m = SE.detect_context_mismatches(p, {"language": "es-MX", "language_source": "language_layer_text"})
        self.assertEqual([(x["field"], x["osint_value"]) for x in m], [("language", "pt")])

    def test_17_no_sensitive_inference_in_output(self):
        out = SE.enrich_client_state(CS, prof())
        blob = json.dumps(out["osint_context"]).lower()
        for w in ("tinder", "dating", "gambl", "casino", "religion", "political", "health", "age", "orient", "ethnic"):
            self.assertNotIn(w, blob.replace("language", "").replace("message", ""))

    def test_adapter_is_inert_and_compact(self):
        ev = to_shadow_evidence(SE.enrich_client_state(CS, prof()))
        self.assertEqual(set(ev), {"version", "geo_consistency", "language_consistency", "identity_consistency",
                                   "public_context_available", "context_mismatch_fields", "confidence_type"})
        self.assertIsNone(to_shadow_evidence({"stage": "x"}))
        self.assertIsNone(to_shadow_evidence(None))

    def test_19_deterministic(self):
        a = json.dumps(SE.enrich_client_state(CS, prof()), sort_keys=True)
        b = json.dumps(SE.enrich_client_state(CS, prof()), sort_keys=True)
        self.assertEqual(a, b)


if __name__ == "__main__":
    unittest.main()
