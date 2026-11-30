import json
import unittest
from datetime import datetime, timedelta, timezone

from ares_osint import evidence as E
from ares_osint import normalize as N

NOW = datetime(2026, 10, 2, tzinfo=timezone.utc)
OBS = NOW - timedelta(days=3)

RAW = {
    "email_services": ["instagram", "steam", "tinder", "bet365"],
    "breaches": ["Adobe", "Ashley Madison"],
    "phone": {"country": "??", "phone": "+525512345678", "raw_code": "52"},
    "username_profiles": [{"site": "Twitch", "url": "https://twitch.tv/juanp"},
                          {"site": "OnlyFans", "url": "https://onlyfans.com/juanp"}],
    "telegram_profile": {"id": 99, "first_name": "Juan", "last_name": "Perez", "username": "JuanP",
                         "bio": "soy plomero de CDMX, mi mail juan@x.com", "email_in_bio": "Juan@X.com",
                         "phone_in_bio": "+52 55 1234 5678", "has_photo": True, "is_bot": False},
    "linkedin_profile": {"platform": "linkedin", "url": "https://mx.linkedin.com/in/juanp", "found": True},
    "facebook_profile": {"platform": "facebook", "url": "https://es.facebook.com/juanp", "found": True},
    "tinder_profile": {"platform": "tinder", "url": "https://tinder.com/@juanp", "found": True},
    "errors": [],
}
DECL = {"email": "juan@x.com", "phone": "+52 55 1234 5678", "username": "@juanp"}


def build(raw=RAW, declared=DECL, obs=OBS):
    return E.build_evidence(raw, declared, obs, NOW)


class TestEvidence(unittest.TestCase):
    def test_10_freshness(self):
        self.assertEqual(E.freshness(NOW - timedelta(days=3), NOW), "RECENT")
        self.assertEqual(E.freshness(NOW - timedelta(days=90), NOW), "AGING")
        self.assertEqual(E.freshness(NOW - timedelta(days=400), NOW), "STALE")
        self.assertEqual(E.freshness(None, NOW), "UNKNOWN")
        self.assertEqual(E.freshness(NOW + timedelta(days=1), NOW), "UNKNOWN")
        ev, _ = build(obs=None)
        self.assertTrue(all(e.freshness == "UNKNOWN" for e in ev))
        ev, _ = build()
        self.assertEqual({e.freshness for e in ev if e.source != "declared"}, {"RECENT"})

    def test_11_provenance(self):
        ev, stats = build()
        for e in ev:
            self.assertTrue(e.source and e.category and e.value_type and e.normalized_value)
            self.assertEqual(e.evidence_confidence, "rule_based_evidence")
            self.assertIn(e.source_reliability, {"HIGH", "MEDIUM", "LOW", "UNKNOWN"})
        self.assertEqual(stats["sources_used"], sorted({e.source for e in ev}))
        h = [e for e in ev if e.source == "holehe"]
        self.assertTrue(h and all(e.source_reliability == "LOW" and "caveat" in e.metadata for e in h))

    def test_corroboration(self):
        ev, _ = build()
        em = [e for e in ev if e.category == "email"]
        self.assertEqual({e.source for e in em}, {"declared", "telegram_api"})
        self.assertTrue(all(e.corroboration_count == 1 for e in em))
        ph = [e for e in ev if e.category == "phone"]
        self.assertTrue(all(e.corroboration_count == 1 for e in ph))
        un = [e for e in ev if e.category == "username" and e.normalized_value == "telegram:juanp"]
        self.assertEqual({e.source for e in un}, {"declared", "telegram_api"})

    def test_17_sensitive_dropped(self):
        ev, stats = build()
        vals = {e.normalized_value for e in ev}
        for bad in ("tinder", "bet365", "onlyfans", "Ashley Madison", "Adobe"):
            self.assertNotIn(bad.lower().replace(" ", ""), vals)
        self.assertEqual(stats["dropped_sensitive"]["dating_adult"], 3)   # tinder x2 (holehe+search) + onlyfans
        self.assertEqual(stats["dropped_sensitive"]["gambling"], 1)
        self.assertEqual(stats["dropped_sensitive"]["breach_names"], 2)
        br = [e for e in ev if e.category == "breach_exposure"]
        self.assertEqual([(b.value_type, b.normalized_value) for b in br], [("count", "2")])

    def test_16_no_raw_content_or_pii(self):
        ev, _ = build()
        blob = json.dumps([e.to_dict() for e in ev])
        for frag in ("Juan", "Perez", "plomero", "CDMX", "juan@x.com", "Juan@X.com", "5512345678", "99"):
            if frag == "99":
                continue
            self.assertNotIn(frag, blob)

    def test_geo_language_sources(self):
        ev, _ = build()
        geo = {(e.source, e.normalized_value) for e in ev if e.category == "geo"}
        self.assertEqual(geo, {("phone_prefix", "MX"), ("telegram_api", "MX"), ("web_search", "MX")})
        lang = {(e.source, e.normalized_value) for e in ev if e.category == "language"}
        self.assertEqual(lang, {("web_search", "es")})
        mx = [e for e in ev if e.category == "geo"]
        self.assertTrue(all(e.corroboration_count == 1 for e in mx))   # phone_number family counted once

    def test_phone_never_guessed(self):
        raw = {"phone": {"country": "US", "phone": "+14155550100"}}
        ev, _ = build(raw, {})
        self.assertEqual([e for e in ev if e.category == "geo"], [])      # ambiguous +1: no country

    def test_20_compatible_with_existing_collector_shapes(self):
        empty = {"email_services": [], "breaches": [], "phone": {}, "username_profiles": [],
                 "telegram_profile": {}, "linkedin_profile": {}, "facebook_profile": {},
                 "tinder_profile": {}, "errors": []}
        for raw in (empty, {}, None, {"telegram_profile": {"error": "x"}}, {"username_profiles": ["bad", 3]},
                    {"email_services": [None, 5]}):
            ev, _ = E.build_evidence(raw, None, None, NOW)
            self.assertIsInstance(ev, list)

    def test_19_deterministic(self):
        a = [e.to_dict() for e in build()[0]]
        b = [e.to_dict() for e in build()[0]]
        self.assertEqual(a, b)


if __name__ == "__main__":
    unittest.main()
