import json
import time
import unittest
from datetime import datetime, timedelta, timezone

from ares_osint.profile import build_profile
from tests.ares_osint.test_evidence import DECL, RAW

NOW = datetime(2026, 10, 2, tzinfo=timezone.utc)
OBS = NOW - timedelta(days=3)


class TestProfile(unittest.TestCase):
    def test_12_construction(self):
        p = build_profile(RAW, DECL, OBS, NOW).to_dict()
        self.assertEqual(set(p), {"identity", "geo", "language", "professional_context", "public_context",
                                  "consistency", "evidence", "metadata"})
        self.assertEqual(p["identity"]["email_consistency"], "MEDIUM")
        self.assertEqual(p["identity"]["phone_consistency"], "MEDIUM")
        self.assertEqual(p["identity"]["username_consistency"], "MEDIUM")
        self.assertEqual(p["identity"]["overall_consistency"], "MEDIUM")   # 3 identifier types but ONE source family -> capped
        self.assertEqual(p["geo"]["country"], "MX")
        self.assertEqual(p["geo"]["consistency"], "HIGH")                  # phone_number + linkedin_site families
        self.assertEqual(p["geo"]["source_count"], 2)
        self.assertEqual(p["language"], {"languages": ["es"], "source_count": 1, "consistency": "LOW", "sources": ["facebook_site"]})
        self.assertFalse(p["professional_context"]["available"])
        self.assertEqual(p["professional_context"]["explicit_items"], [])
        self.assertIn("twitch", p["public_context"]["platform_presence"])
        self.assertNotIn("tinder", p["public_context"]["platform_presence"])
        self.assertTrue(p["public_context"]["only_low_reliability_sources"])
        self.assertEqual(p["public_context"]["breach_record_count"], 2)
        self.assertEqual(p["metadata"]["generated_at"], NOW.isoformat())
        self.assertIn("phoneinfoga_not_an_active_collector", p["metadata"]["known_limitations"])
        json.dumps(p)                                                      # serialisable

    def test_16_18_no_content_no_credentials(self):
        raw = json.loads(json.dumps(RAW))
        raw["api_key"] = "SECRET123"
        raw["telegram_profile"].update(session="STRING_SESSION_XYZ", token="TKN999", password="pw")
        raw["messages"] = [{"text": "mensaje privado del cliente"}]
        blob = json.dumps(build_profile(raw, DECL, OBS, NOW).to_dict())
        for frag in ("SECRET123", "STRING_SESSION_XYZ", "TKN999", "pw\"", "mensaje privado", "plomero", "Juan",
                     "Perez", "CDMX", "juan@x.com", "5512345678"):
            self.assertNotIn(frag, blob)

    def test_signature_has_no_message_input(self):
        import inspect
        params = set(inspect.signature(build_profile).parameters)
        self.assertEqual(params, {"osint_data", "declared", "observed_at", "now"})

    def test_empty_profile(self):
        p = build_profile({}, None, None, NOW).to_dict()
        self.assertEqual(p["identity"]["overall_consistency"], "UNKNOWN")
        self.assertIsNone(p["geo"]["country"])
        self.assertEqual(p["public_context"]["account_count"], 0)
        self.assertFalse(p["public_context"]["only_low_reliability_sources"])

    def test_19_deterministic(self):
        a = json.dumps(build_profile(RAW, DECL, OBS, NOW).to_dict(), sort_keys=True)
        b = json.dumps(build_profile(RAW, DECL, OBS, NOW).to_dict(), sort_keys=True)
        self.assertEqual(a, b)

    def test_performance_under_100ms(self):
        big = json.loads(json.dumps(RAW))
        big["email_services"] = [f"service{i}" for i in range(150)]
        big["username_profiles"] = [{"site": f"site{i}", "url": f"https://s{i}.com/u"} for i in range(150)]
        t = time.perf_counter()
        for _ in range(10):
            build_profile(big, DECL, OBS, NOW)
        self.assertLess((time.perf_counter() - t) / 10 * 1000, 100)


if __name__ == "__main__":
    unittest.main()
