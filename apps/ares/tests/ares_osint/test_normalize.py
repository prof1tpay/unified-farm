import unittest

from ares_osint import normalize as N


class TestNormalize(unittest.TestCase):
    def test_1_email(self):
        self.assertEqual(N.normalize_email("  Juan.Perez+x@Gmail.COM "), "juan.perez+x@gmail.com")
        for bad in ("nope", "a@b", "@x.com", "", None, 5):
            self.assertIsNone(N.normalize_email(bad))

    def test_2_phone(self):
        self.assertEqual(N.normalize_phone("+52 (55) 1234-5678"), ("+525512345678", "MX"))
        self.assertEqual(N.normalize_phone("0052 55 1234 5678"), ("+525512345678", "MX"))
        self.assertEqual(N.normalize_phone("5512345678"), ("5512345678", None))       # no country evidence
        self.assertEqual(N.normalize_phone("+593 99 123 4567")[1], "EC")               # 3-digit code
        self.assertEqual(N.normalize_phone("+1 415 555 0100"), ("+14155550100", None))  # ambiguous: not guessed
        self.assertEqual(N.normalize_phone("+7 912 345 67 89")[1], None)                # RU/KZ ambiguous
        self.assertEqual(N.normalize_phone("123"), (None, None))

    def test_3_username(self):
        self.assertEqual(N.normalize_username("@JuanP"), ("juanp", None))
        self.assertEqual(N.normalize_username("https://t.me/JuanP?start=1"), ("juanp", "telegram"))
        self.assertEqual(N.normalize_username("x.com/Foo_Bar", None), ("foo_bar", "twitter"))
        self.assertEqual(N.normalize_username("@juanp", "telegram"), ("juanp", "telegram"))
        self.assertEqual(N.normalize_username("a b!"), (None, None))

    def test_4_url(self):
        self.assertEqual(N.normalize_url("HTTP://WWW.Example.com/Path/?utm_source=x&id=7&fbclid=z#frag"),
                         "https://example.com/Path?id=7")
        self.assertEqual(N.normalize_url("linkedin.com/in/foo/"), "https://linkedin.com/in/foo")
        self.assertIsNone(N.normalize_url("not a url"))
        self.assertIsNone(N.normalize_url(None))

    def test_geo_and_pseudonym(self):
        self.assertEqual(N.normalize_country(" mx "), "MX")
        self.assertIsNone(N.normalize_country("??"))
        self.assertIsNone(N.normalize_country("Atlantis"))
        t = N.pseudonym("email", "a@b.com")
        self.assertEqual(t, N.pseudonym("email", "a@b.com"))
        self.assertNotIn("a@b.com", t)
        self.assertNotEqual(t, N.pseudonym("phone", "a@b.com"))


if __name__ == "__main__":
    unittest.main()
