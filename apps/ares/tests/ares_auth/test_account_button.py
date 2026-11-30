"""The topbar Account button opens the existing #account screen (real panel.html, headless Chromium, stub backend; skipped without playwright)."""
import json
import unittest
from pathlib import Path

PANEL = Path(__file__).resolve().parents[2] / "templates" / "panel.html"
try:
    from playwright.sync_api import sync_playwright
except Exception:  # pragma: no cover
    sync_playwright = None


@unittest.skipIf(sync_playwright is None, "playwright not installed")
class AccountButton(unittest.TestCase):
    def test_button_opens_account_and_close_returns(self):
        html = PANEL.read_text(encoding="utf-8")
        with sync_playwright() as p:
            try:
                b = p.chromium.launch()
            except Exception:
                self.skipTest("chromium not available")
            ctx = b.new_context()
            ctx.add_init_script("localStorage.setItem('admin_token','t')")
            pg = ctx.new_page()
            pg.route("**/api/auth/totp", lambda r: r.fulfill(json={"enabled": False, "recovery_left": 0}))
            pg.route("**/api/**", lambda r: r.fulfill(json={}) if "/api/auth/totp" not in r.request.url else r.fallback())
            pg.route("**/app", lambda r: r.fulfill(body=html, content_type="text/html"))
            pg.goto("http://stub.local/app")
            self.assertEqual(pg.inner_text("#accountBtn"), "Account")
            pg.click("#accountBtn")
            pg.wait_for_selector("#accountBox.on")
            self.assertTrue(pg.is_visible("#totpStart"))
            pg.click("#accClose")
            self.assertFalse(pg.is_visible("#loginBack"))
            pg.click("#accountBtn")                      # works again after closing (hash was cleared)
            pg.wait_for_selector("#accountBox.on")
            b.close()


if __name__ == "__main__":
    unittest.main()
