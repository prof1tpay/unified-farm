import json
import unittest
from datetime import datetime, timezone

from ares_osint import entity_resolution as R
from ares_osint import evidence as E
from ares_osint import normalize as N
from ares_osint.models import OSEvidence

NOW = datetime(2026, 10, 2, tzinfo=timezone.utc)


def ev(source, category, value, rel="MEDIUM", family=None, vt="identifier"):
    return OSEvidence(source, category, vt, value, None, rel, "UNKNOWN", 0, "rule_based_evidence",
                      {"family": family or source})


def em(v):
    return N.pseudonym("email", v)


def ph(v):
    return N.pseudonym("phone", v)


class TestResolution(unittest.TestCase):
    def test_5_exact_email(self):
        r = R.resolve([ev("declared", "email", em("a@x.com"), "UNKNOWN"), ev("telegram_api", "email", em("a@x.com"))])
        self.assertEqual(r["identity"]["email_consistency"], "MEDIUM")
        self.assertIn("email_exact", r["signals"])
        self.assertEqual(r["identity"]["overall_consistency"], "LOW")        # single match: no identity claim
        self.assertEqual(r["confidence_type"], "rule_based_evidence")

    def test_6_exact_phone(self):
        r = R.resolve([ev("declared", "phone", ph("+525512345678"), "UNKNOWN"),
                       ev("telegram_api", "phone", ph("+525512345678"))])
        self.assertEqual(r["identity"]["phone_consistency"], "MEDIUM")
        self.assertIn("phone_exact", r["signals"])
        d = R.resolve([ev("declared", "phone", ph("+525500000000"), "UNKNOWN"),
                       ev("telegram_api", "phone", ph("+525512345678"))])
        self.assertEqual(d["identity"]["phone_consistency"], "LOW")          # different number: no link
        self.assertNotIn("phone_exact", d["signals"])

    def test_7_username_only_never_high(self):
        base = [ev("declared", "username", "telegram:juanp", "UNKNOWN"),
                ev("telegram_api", "username", "telegram:juanp", "HIGH"),
                ev("sherlock", "username", "telegram:juanp", "LOW")]
        geo = [ev("phone_prefix", "geo", "MX", family="phone_number", vt="country"),
               ev("web_search", "geo", "MX", "LOW", family="linkedin_site", vt="country")]
        for evs in (base[:2], base, base + geo):
            r = R.resolve(evs)
            self.assertNotEqual(r["identity"]["overall_consistency"], "HIGH")
            self.assertNotEqual(r["identity"]["username_consistency"], "UNKNOWN")
        self.assertEqual(R.resolve(base)["identity"]["username_consistency"], "MEDIUM")   # capped even with 2 families
        self.assertEqual(R.resolve(base[:2])["identity"]["overall_consistency"], "LOW")
        self.assertEqual(R.resolve(base + geo)["identity"]["overall_consistency"], "MEDIUM")
        # different platform, same handle: not the same exact username+platform
        r = R.resolve([ev("declared", "username", "telegram:juanp", "UNKNOWN"), ev("sherlock", "username", "twitch:juanp", "LOW")])
        self.assertNotIn("username_platform", r["signals"])

    def test_8_multi_source_and_high(self):
        evs = [ev("declared", "email", em("a@x.com"), "UNKNOWN"), ev("telegram_api", "email", em("a@x.com")),
               ev("other_src", "email", em("a@x.com"), "MEDIUM"),
               ev("declared", "phone", ph("+525512345678"), "UNKNOWN"), ev("telegram_api", "phone", ph("+525512345678"))]
        r = R.resolve(evs)
        self.assertEqual(r["identity"]["email_consistency"], "HIGH")
        self.assertIn("multi_source:email", r["signals"])
        self.assertEqual(r["identifier_types_matched"], 2)
        self.assertEqual(r["identity"]["overall_consistency"], "HIGH")
        # same family counted once -> no multi-source
        r = R.resolve([ev("declared", "email", em("a@x.com"), "UNKNOWN"), ev("telegram_api", "email", em("a@x.com")),
                       ev("telegram_api", "email", em("a@x.com"))])
        self.assertNotIn("multi_source:email", r["signals"])

    def test_9_conflicting_geo(self):
        g = R.resolve_geo([ev("phone_prefix", "geo", "MX", family="phone_number"),
                           ev("web_search", "geo", "ES", "LOW", family="linkedin_site")])
        self.assertEqual(g["consistency"], "CONFLICTING")
        self.assertIsNone(g["country"])
        self.assertEqual(g["conflicting_values"], ["ES", "MX"])
        evs = [ev("declared", "email", em("a@x.com"), "UNKNOWN"), ev("telegram_api", "email", em("a@x.com")),
               ev("o", "email", em("a@x.com")), ev("declared", "phone", ph("+5255"), "UNKNOWN"),
               ev("telegram_api", "phone", ph("+5255")),
               ev("phone_prefix", "geo", "MX", family="phone_number"), ev("web_search", "geo", "ES", "LOW", family="linkedin_site")]
        r = R.resolve(evs)
        self.assertNotIn("geo_consistent", r["signals"])
        self.assertNotEqual(r["identity"]["overall_consistency"], "HIGH")
        ok = R.resolve_geo([ev("phone_prefix", "geo", "MX", family="phone_number"),
                            ev("telegram_api", "geo", "MX", "LOW", family="phone_number")])
        self.assertEqual((ok["consistency"], ok["source_count"]), ("MEDIUM", 1))   # same phone number = one family

    def test_unknown_when_nothing_comparable(self):
        self.assertEqual(R.resolve([])["identity"]["overall_consistency"], "UNKNOWN")
        r = R.resolve([ev("declared", "email", em("a@x.com"), "UNKNOWN")])
        self.assertEqual(r["identity"]["email_consistency"], "UNKNOWN")
        self.assertEqual(r["identity"]["overall_consistency"], "UNKNOWN")

    def test_19_deterministic_and_pii_free(self):
        evs = [ev("declared", "email", em("a@x.com"), "UNKNOWN"), ev("telegram_api", "email", em("a@x.com"))]
        a = json.dumps([c.to_dict() for c in R.resolve(evs)["candidates"]], sort_keys=True)
        b = json.dumps([c.to_dict() for c in R.resolve(list(reversed(evs)))["candidates"]], sort_keys=True)
        self.assertEqual(a, b)
        self.assertNotIn("a@x.com", a)

    def test_17_resolution_ignores_sensitive_and_names(self):
        raw = {"telegram_profile": {"first_name": "Juan", "bio": "x", "has_photo": True, "username": "juanp"},
               "tinder_profile": {"found": True, "url": "https://tinder.com/@juanp"}}
        evs, _ = E.build_evidence(raw, {"username": "juanp"}, None, NOW)
        blob = json.dumps(R.resolve(evs), default=lambda o: o.to_dict())
        for frag in ("Juan", "tinder", "has_photo", "photo"):
            self.assertNotIn(frag, blob)


if __name__ == "__main__":
    unittest.main()
