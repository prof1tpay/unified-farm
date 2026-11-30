import ast
import asyncio
import re
import unittest
from datetime import datetime, timezone
from pathlib import Path

from ares_osint.profile import build_profile
from tests.ares_osint.test_evidence import DECL, RAW

ROOT = Path(__file__).resolve().parents[2]
PKG = ROOT / "ares_osint"
FILES = sorted(PKG.glob("*.py"))
STDLIB_OK = {"re", "copy", "dataclasses", "datetime", "hashlib", "urllib", "typing", "__future__"}
BANNED_NAMES = {"open", "exec", "eval", "compile", "__import__", "input"}
BANNED_ATTRS = {"system", "popen", "send_message", "reply", "connect", "post", "request", "urlopen", "write", "commit", "execute"}


class TestSafety(unittest.TestCase):
    def test_no_network_llm_or_side_effects(self):
        for p in FILES:
            tree = ast.parse(p.read_text())
            for n in ast.walk(tree):
                if isinstance(n, ast.Import):
                    for a in n.names:
                        self.assertIn(a.name.split(".")[0], STDLIB_OK, f"{p.name}: {a.name}")
                if isinstance(n, ast.ImportFrom):
                    root = (n.module or "").split(".")[0]
                    self.assertIn(root, STDLIB_OK | {"ares_osint"}, f"{p.name}: {n.module}")
                    if root == "urllib":
                        self.assertEqual(n.module, "urllib.parse")      # parsing only, never urllib.request
                if isinstance(n, ast.Name):
                    self.assertNotIn(n.id, BANNED_NAMES, p.name)
                if isinstance(n, ast.Attribute):
                    self.assertNotIn(n.attr, BANNED_ATTRS, f"{p.name}: .{n.attr}")
                if isinstance(n, (ast.Await, ast.AsyncFunctionDef)):
                    self.fail(f"{p.name}: async/await not allowed")

    def test_no_credentials_or_secrets_handling(self):
        for p in FILES:
            src = p.read_text().lower()
            for w in ("api_key", "password", "session_string", "bearer", "authorization", "os.environ", "getenv"):
                self.assertNotIn(w, src, f"{p.name}: {w}")

    def test_not_wired_into_production(self):
        for target in ("main.py", "client_state.py", "scout.py", "classifier.py", "osint_guard.py", "run.py"):
            self.assertNotIn("ares_osint", (ROOT / target).read_text(), target)
        for p in (ROOT / "ares_shadow").glob("*.py"):
            self.assertNotIn("ares_osint", p.read_text(), p.name)      # shadow scoring untouched
        forbidden = {"scout", "classifier", "main", "ares_shadow", "telethon", "osint_guard", "client_state"}
        for p in FILES:
            for n in ast.walk(ast.parse(p.read_text())):
                mods = [a.name for a in n.names] if isinstance(n, ast.Import) else \
                       [n.module or ""] if isinstance(n, ast.ImportFrom) else []
                for m in mods:
                    self.assertNotIn(m.split(".")[0], forbidden, f"{p.name}: imports {m}")

    def test_20_existing_collectors_compatible(self):
        import scout
        from classifier import classify_osint
        empty = asyncio.run(scout.collect_osint())          # no identifiers -> returns template, zero I/O
        self.assertEqual(set(empty), {"email_services", "breaches", "phone", "username_profiles", "telegram_profile",
                                      "linkedin_profile", "facebook_profile", "tinder_profile", "errors"})
        p = build_profile(empty, None, None, datetime(2026, 10, 2, tzinfo=timezone.utc)).to_dict()
        self.assertEqual(p["identity"]["overall_consistency"], "UNKNOWN")
        # same data also still works with the legacy classifier (unchanged behaviour)
        legacy = classify_osint(RAW)
        self.assertIn("priority", legacy)
        self.assertIn("region", legacy)
        prof = build_profile(RAW, DECL, None, datetime(2026, 10, 2, tzinfo=timezone.utc))
        self.assertTrue(prof.evidence)

    def test_no_sensitive_profiling_fields_exist(self):
        words = r"(gender|sex|age|race|ethnic|religion|politic|orientation|health|income|credit|trust(worthy)?|reliab(le|ility) person|good_client|bad_client|risk_score)"
        for p in FILES:
            for n in ast.walk(ast.parse(p.read_text())):
                name = getattr(n, "id", None) or getattr(n, "arg", None) or getattr(n, "name", None)
                if isinstance(name, str):
                    self.assertIsNone(re.search(rf"\b{words}\b", name), f"{p.name}: {name}")


if __name__ == "__main__":
    unittest.main()
