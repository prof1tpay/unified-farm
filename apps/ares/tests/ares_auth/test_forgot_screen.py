"""Forgot password must stay on the reset screen while the background pollers (which call openLogin() when signed out) keep firing.
Runs the real templates/panel.html in headless Chromium against a stub backend; skipped when playwright/chromium is not installed."""
import os
import unittest
from pathlib import Path

PANEL = Path(__file__).resolve().parents[2] / "templates" / "panel.html"
try:
    from playwright.sync_api import sync_playwright
except Exception:  # pragma: no cover
    sync_playwright = None


@unittest.skipIf(sync_playwright is None, "playwright not installed")
class ForgotScreen(unittest.TestCase):
    def test_reset_screen_survives_pollers(self):
        html = PANEL.read_text(encoding="utf-8")
        with sync_playwright() as p:
            try:
                b = p.chromium.launch()
            except Exception:
                self.skipTest("chromium not available")
            pg = b.new_page()
            pg.route("**/api/auth/status", lambda r: r.fulfill(json={"totp_enabled": False}))
            pg.route("**/api/**", lambda r: r.fulfill(status=401, json={"detail": "x"}) if "/api/auth/status" not in r.request.url else r.fallback())
            pg.route("**/app", lambda r: r.fulfill(body=html, content_type="text/html"))
            pg.goto("http://stub.local/app")
            pg.wait_for_selector("#loginBack.open")
            pg.click("#lgForgot")
            pg.wait_for_selector("#resetForm.on")
            pg.fill("#rsCode", "abc")
            for _ in range(5):                       # what the 15s load() / 5s loadBotStatus() timers do while signed out
                pg.evaluate("load()")
                pg.evaluate("loadBotStatus && loadBotStatus()")
                pg.wait_for_timeout(150)
            self.assertTrue(pg.is_visible("#resetForm"))
            self.assertFalse(pg.is_visible("#loginForm"))
            self.assertEqual(pg.input_value("#rsCode"), "abc")   # typed input not wiped either
            pg.click("[data-goto=login]")                        # explicit back still works
            self.assertTrue(pg.is_visible("#loginForm"))
            b.close()


if __name__ == "__main__":
    unittest.main()
