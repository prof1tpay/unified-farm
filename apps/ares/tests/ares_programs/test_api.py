import unittest
from pathlib import Path

import httpx
from fastapi import Depends, FastAPI, HTTPException, Request
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

from ares_programs import migrate
from ares_programs.api import build_router

ROOT = Path(__file__).resolve().parents[2]
GOOD = {"program_id": "casinox-mx", "name": "Casino X MX", "brand": "CasinoX", "countries": ["MX"], "currency": "MXN",
        "registration_url": "https://casinox.example/reg", "promo_code": "WELCOME50", "min_deposit": 100}
H = {"X-Admin-Token": "good"}


async def fake_require_admin(request: Request):                 # same contract as main.require_admin
    if request.headers.get("X-Admin-Token", "") != "good":
        raise HTTPException(status_code=401, detail="Missing token")
    return "good"


class Base(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.engine = create_async_engine("sqlite+aiosqlite://", poolclass=StaticPool)
        await migrate.ensure_schema(self.engine)
        self.sf = async_sessionmaker(self.engine, expire_on_commit=False)
        self.audits = []

        async def audit(action, ip=None, details=None, user_id=None):
            self.audits.append((action, details))
        self.app = FastAPI()
        self.router = build_router(fake_require_admin, self.sf, audit)
        self.app.include_router(self.router)
        self.c = httpx.AsyncClient(transport=httpx.ASGITransport(app=self.app), base_url="http://t")

    async def asyncTearDown(self):
        await self.c.aclose()
        await self.engine.dispose()

    async def mk(self, **over):
        r = await self.c.post("/api/programs", json={**GOOD, **over}, headers=H)
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()["program"]


class AuthTests(Base):
    async def test_every_route_requires_admin(self):
        routes = [(r.path, sorted(r.methods - {"HEAD", "OPTIONS"})) for r in self.router.routes]
        self.assertGreaterEqual(len(routes), 7)
        self.assertEqual([d.dependency for d in self.router.dependencies], [fake_require_admin])   # router-wide guard
        for path, methods in routes:
            url = path.replace("{program_id}", "casinox-mx")
            for m in methods:
                for headers in ({}, {"X-Admin-Token": "bad"}, {"Authorization": "Bearer good"}):
                    r = await self.c.request(m, url, json={}, headers=headers)
                    self.assertEqual(r.status_code, 401, (m, url, headers))
        self.assertEqual(self.audits, [])                       # nothing happened without auth

    async def test_unauthenticated_cannot_create_or_change(self):
        r = await self.c.post("/api/programs", json=GOOD)
        self.assertEqual(r.status_code, 401)
        await self.mk()
        self.assertEqual((await self.c.patch("/api/programs/casinox-mx", json={"name": "H"})).status_code, 401)
        self.assertEqual((await self.c.post("/api/programs/casinox-mx/activate")).status_code, 401)
        self.assertEqual((await self.c.get("/api/programs/casinox-mx", headers=H)).json()["program"]["name"], "Casino X MX")

    def test_main_wiring_uses_existing_auth(self):
        src = (ROOT / "main.py").read_text(encoding="utf-8")
        self.assertEqual(src.count("ares_programs"), 1)
        i = src.index("_programs_router(require_admin, SessionLocal, audit_log)")
        self.assertGreater(i, src.index("async def require_admin"))
        self.assertGreater(i, src.index("async def audit_log"))


class CrudApiTests(Base):
    async def test_create_read_update_list(self):
        p = await self.mk()
        self.assertEqual((p["program_id"], p["active"], p["updated_by"], p["countries"], p["min_deposit"]),
                         ("casinox-mx", False, "admin", ["MX"], 100.0))
        got = (await self.c.get("/api/programs/casinox-mx", headers=H)).json()["program"]
        self.assertEqual(got, p)
        r = await self.c.patch("/api/programs/casinox-mx", json={"promo_code": "NEW", "min_withdrawal": 50.5}, headers=H)
        u = r.json()["program"]
        self.assertEqual((u["promo_code"], u["min_withdrawal"], u["created_at"]), ("NEW", 50.5, p["created_at"]))
        self.assertGreaterEqual(u["updated_at"], p["updated_at"])
        lst = (await self.c.get("/api/programs", headers=H)).json()
        self.assertEqual([x["program_id"] for x in lst["programs"]], ["casinox-mx"])

    async def test_activate_deactivate_and_filters(self):
        await self.mk()
        await self.mk(program_id="other-co", countries=["CO"], currency="COP", brand="Other")
        r = await self.c.post("/api/programs/casinox-mx/activate", headers=H)
        self.assertTrue(r.json()["program"]["active"])
        q = lambda s: self.c.get("/api/programs" + s, headers=H)
        self.assertEqual([x["program_id"] for x in (await q("?active=true")).json()["programs"]], ["casinox-mx"])
        self.assertEqual([x["program_id"] for x in (await q("?active=false")).json()["programs"]], ["other-co"])
        self.assertEqual([x["program_id"] for x in (await q("?country=co")).json()["programs"]], ["other-co"])
        self.assertEqual((await q("?active=maybe")).status_code, 400)
        ctx = (await self.c.get("/api/programs/context?country=mx&currency=mxn", headers=H)).json()
        self.assertEqual((ctx["program"]["program_id"], ctx["matches"]), ("casinox-mx", 1))
        r = await self.c.post("/api/programs/casinox-mx/deactivate", headers=H)
        self.assertFalse(r.json()["program"]["active"])
        ctx = (await self.c.get("/api/programs/context?country=mx", headers=H)).json()
        self.assertEqual((ctx["program"], ctx["matches"]), (None, 0))          # inactive never served as active

    async def test_validation_errors_are_400_with_field_messages(self):
        r = await self.c.post("/api/programs", json={**GOOD, "registration_url": "javascript:x", "min_deposit": -1}, headers=H)
        self.assertEqual(r.status_code, 400)
        errs = r.json()["detail"]["errors"]
        self.assertTrue({"registration_url", "min_deposit"} <= set(errs))
        r = await self.c.post("/api/programs", json={"program_id": "d1", "name": "N", "active": True}, headers=H)
        self.assertEqual(r.status_code, 400)
        self.assertIn("brand", r.json()["detail"]["errors"])
        self.assertEqual((await self.c.get("/api/programs", headers=H)).json()["programs"], [])      # nothing saved

    async def test_not_found_conflict_and_bad_bodies(self):
        self.assertEqual((await self.c.get("/api/programs/nope", headers=H)).status_code, 404)
        self.assertEqual((await self.c.patch("/api/programs/nope", json={"name": "x"}, headers=H)).status_code, 404)
        self.assertEqual((await self.c.post("/api/programs/nope/activate", headers=H)).status_code, 404)
        self.assertEqual((await self.c.post("/api/programs/nope/deactivate", headers=H)).status_code, 404)
        await self.mk()
        self.assertEqual((await self.c.post("/api/programs", json=GOOD, headers=H)).status_code, 409)
        for body in (b"not json", b"[1,2]", b"\"str\""):
            r = await self.c.post("/api/programs", content=body, headers={**H, "Content-Type": "application/json"})
            self.assertEqual(r.status_code, 400)
        r = await self.c.patch("/api/programs/casinox-mx", json={"program_id": "x"}, headers=H)
        self.assertEqual(r.status_code, 400)
        r = await self.c.patch("/api/programs/casinox-mx", json={"active": True}, headers=H)
        self.assertEqual(r.status_code, 400)                                  # status only via activate/deactivate
        self.assertEqual((await self.c.patch("/api/programs/casinox-mx", json={"zzz": 1}, headers=H)).status_code, 400)

    async def test_client_cannot_forge_updated_by(self):
        r = await self.c.post("/api/programs", json={**GOOD, "updated_by": "root"}, headers=H)
        self.assertEqual(r.status_code, 400)                                  # unknown field
        p = await self.mk()
        self.assertEqual(p["updated_by"], "admin")

    async def test_audit_log_entries(self):
        await self.mk()
        await self.c.patch("/api/programs/casinox-mx", json={"name": "N2"}, headers=H)
        await self.c.post("/api/programs/casinox-mx/activate", headers=H)
        await self.c.post("/api/programs/casinox-mx/deactivate", headers=H)
        self.assertEqual([a for a, _ in self.audits], ["partner_program_created", "partner_program_updated",
                                                      "partner_program_activated", "partner_program_deactivated"])
        self.assertTrue(all("casinox-mx" in d for _, d in self.audits))
        self.assertNotIn("WELCOME50", " ".join(d for _, d in self.audits))   # values are not copied into the audit log

    async def test_injection_via_path_query_and_body(self):
        await self.mk()
        evil = "x'; DROP TABLE partner_programs;--"
        for url in ("/api/programs/" + evil, "/api/programs?country=" + evil, "/api/programs?brand=%27%20OR%201%3D1--",
                    "/api/programs/context?country=" + evil + "&brand=" + evil + "&currency=" + evil):
            r = await self.c.get(url, headers=H)
            self.assertIn(r.status_code, (200, 404, 400), url)
        r = await self.c.post("/api/programs", json={**GOOD, "program_id": "inj1", "name": evil, "notes": "<script>alert(1)</script>"}, headers=H)
        self.assertEqual(r.status_code, 200)
        self.assertEqual((await self.c.get("/api/programs/inj1", headers=H)).json()["program"]["name"], evil)
        self.assertEqual(len((await self.c.get("/api/programs", headers=H)).json()["programs"]), 2)

    async def test_storage_failure_is_503_not_a_crash(self):
        await migrate.rollback_schema(self.engine)                            # table not migrated
        for m, u, kw in (("GET", "/api/programs", {}), ("GET", "/api/programs/x", {}),
                         ("POST", "/api/programs", {"json": GOOD}), ("GET", "/api/programs/context", {})):
            r = await self.c.request(m, u, headers=H, **kw)
            self.assertEqual(r.status_code, 503, (m, u))
            self.assertEqual(r.json()["detail"]["error"], "programs_unavailable")


class PanelTests(unittest.TestCase):
    HTML = (ROOT / "templates" / "panel.html").read_text(encoding="utf-8")

    def test_page_present_and_uses_panel_auth(self):
        h = self.HTML
        self.assertIn('data-view="programs"', h)
        self.assertIn('id="view-programs"', h)
        self.assertIn("programs: ['nav.platform', 'nav.programs']", h)
        self.assertIn("nav.programs", h)
        self.assertIn("/api/programs", h)
        js = h[h.index("/* ---------- partner programs"):]
        self.assertIn("authFetch(", js)
        self.assertIn("confirm(", js)                                          # confirmation before (de)activation
        self.assertNotIn("innerHTML", js.split("/* ---------- end partner programs")[0])   # values only via textContent/value

    def test_i18n_keys_in_both_languages(self):
        import re
        en = self.HTML[self.HTML.index("    en: {"):self.HTML.index("    ru: {")]
        ru = self.HTML[self.HTML.index("    ru: {"):]
        keys = set(re.findall(r'"(pp\.[a-z0-9_.]+)"', en))
        self.assertGreater(len(keys), 20)
        for k in keys:
            self.assertIn(f'"{k}"', ru, k)
        for k in re.findall(r"""t\('(pp\.[a-z0-9_.]+)'\)|data-i18n="(pp\.[a-z0-9_.]+)"|data-i18n-ph="(pp\.[a-z0-9_.]+)\"""", self.HTML):
            for kk in k:
                if kk:
                    self.assertIn(kk, keys, kk)


if __name__ == "__main__":
    unittest.main()
