import ast
import asyncio
import json
import os
import stat
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from ares_evidence.contracts import EvidenceSource, EvidenceType
from ares_sociopath import adapter as A

ROOT = Path(__file__).resolve().parents[2]
PROFILES = json.dumps([
    {"Platform": "GitHub", "URL": "https://github.com/someone", "Username": "someone", "Name": "REAL NAME",
     "Bio": "SECRET BIO", "Content": "<html>raw</html>", "UpdatedAt": "2026-10-01T00:00:00Z"},
    {"Platform": "twitter", "URL": "https://x.com/someone", "IsGuess": True, "Confidence": 0.95,
     "GuessMatch": ["username", "name"]},
    {"Platform": "linkedin", "URL": "https://linkedin.com/in/x", "Error": "login required"},
    {"Platform": "reddit", "URL": "https://reddit.com/u/x", "Authenticated": True},
    "junk", {"URL": "no-platform"},
])


def run(coro):
    return asyncio.run(coro)


class TestParse(unittest.TestCase):
    def test_normal_and_guess_profiles(self):
        ps = A.parse_output(PROFILES)
        self.assertEqual([p["platform"] for p in ps], ["github", "twitter"])
        self.assertFalse(ps[0]["is_guess"]); self.assertTrue(ps[1]["is_guess"])
        self.assertEqual(ps[1]["confidence"], 0.95)
        self.assertNotIn("SECRET BIO", str(ps)); self.assertNotIn("REAL NAME", str(ps)); self.assertNotIn("raw", str(ps))

    def test_malformed(self):
        for bad in ("", "not json", "[1,2", None, "123", '"x"', "{}", "[]"):
            self.assertEqual(A.parse_output(bad), [])
        self.assertEqual(len(A.parse_output('{"Platform":"github","URL":"https://github.com/a"}')), 1)

    def test_bad_confidence_ignored(self):
        p = A.parse_output('[{"Platform":"a","URL":"u","IsGuess":true,"Confidence":7}]')[0]
        self.assertIsNone(p["confidence"])


class TestEvidence(unittest.TestCase):
    def test_structured_evidence(self):
        ev = A.to_evidence(A.parse_output(PROFILES), 123, 5)
        self.assertEqual(len(ev), 2)
        for e in ev:
            self.assertEqual((e.source, e.evidence_type), (EvidenceSource.OSINT, EvidenceType.OSINT_SIGNAL))
            self.assertEqual(e.metadata["source_family"], "sociopath")
            for k in ("platform", "is_guess", "directness", "freshness"):
                self.assertIn(k, e.metadata)
            self.assertIsNotNone(e.reliability); self.assertIsNotNone(e.observed_at)
            self.assertIn("reference_url", e.value)
        gh, tw = ev
        self.assertFalse(gh.metadata["is_guess"]); self.assertEqual(gh.metadata["freshness"], "RECENT")
        self.assertTrue(tw.metadata["is_guess"])
        self.assertLessEqual(tw.confidence, A.GUESS_CONF_CAP)          # 0.95 from the tool is capped
        self.assertLess(tw.confidence, gh.confidence)

    def test_idempotent_ids(self):
        ps = A.parse_output(PROFILES)
        a, b = A.to_evidence(ps + ps, 123), A.to_evidence(ps, 123)
        self.assertEqual([e.evidence_id for e in a], [e.evidence_id for e in b])
        self.assertNotEqual(A.to_evidence(ps, 124)[0].evidence_id, b[0].evidence_id)

    def test_refs_are_compact_and_private(self):
        refs = A.to_refs(A.to_evidence(A.parse_output(PROFILES), 123))
        self.assertEqual({r["platform"] for r in refs}, {"github", "twitter"})
        self.assertNotIn("http", str(refs)); self.assertNotIn("someone", str(refs)); self.assertNotIn("123", str(refs))


class TestCollect(unittest.TestCase):
    def setUp(self):
        d = tempfile.mkdtemp()
        self.exe = os.path.join(d, "sociopath"); Path(self.exe).write_text("#!/bin/sh\n"); os.chmod(self.exe, 0o755)

    def test_disabled_never_executes(self):
        called = []
        async def runner(argv): called.append(argv); return PROFILES
        with mock.patch.dict(os.environ, {A.ENABLED_ENV: "false", A.BIN_ENV: self.exe}), \
             mock.patch("asyncio.create_subprocess_exec") as sp:
            r = run(A.collect("someone", runner=runner))
        self.assertEqual(r, {"status": "disabled", "profiles": []})
        self.assertEqual(called, []); sp.assert_not_called()

    def test_default_is_disabled(self):
        with mock.patch.dict(os.environ, {}, clear=True):
            self.assertFalse(A.enabled())

    def test_binary_missing_is_noop(self):
        for env in ({A.ENABLED_ENV: "true"}, {A.ENABLED_ENV: "true", A.BIN_ENV: "/nonexistent/sociopath"}):
            with mock.patch.dict(os.environ, env), mock.patch("asyncio.create_subprocess_exec") as sp:
                self.assertEqual(run(A.collect("x"))["status"], "unavailable")
                sp.assert_not_called()

    def test_enabled_runs_without_browser_flag(self):
        seen = []
        async def runner(argv): seen.append(argv); return PROFILES
        with mock.patch.dict(os.environ, {A.ENABLED_ENV: "true", A.BIN_ENV: self.exe}):
            r = run(A.collect("@someone", runner=runner))
            u = run(A.collect("https://github.com/someone", runner=runner))
        self.assertEqual(r["status"], "ok"); self.assertEqual(len(r["profiles"]), 2)
        self.assertEqual(seen[0], [self.exe, "--json", "--guess", "someone"])
        self.assertEqual(seen[1], [self.exe, "--json", "https://github.com/someone"])
        self.assertTrue(all("--browser" not in a for a in seen))

    def test_runner_failure_and_timeout(self):
        async def boom(argv): raise RuntimeError("x")
        async def slow(argv): await asyncio.sleep(5)
        with mock.patch.dict(os.environ, {A.ENABLED_ENV: "true", A.BIN_ENV: self.exe}):
            self.assertEqual(run(A.collect("x", runner=boom))["status"], "error")
            self.assertEqual(run(A.collect("x", runner=slow, timeout=0.05))["status"], "error")

    def test_malformed_output_yields_no_profiles(self):
        async def bad(argv): return "<<garbage>>"
        with mock.patch.dict(os.environ, {A.ENABLED_ENV: "true", A.BIN_ENV: self.exe}):
            self.assertEqual(run(A.collect("x", runner=bad)), {"status": "ok", "profiles": []})


class TestIsolation(unittest.TestCase):
    def test_adapter_imports_and_existing_osint_untouched(self):
        for f in (ROOT / "ares_sociopath").glob("*.py"):
            for n in ast.walk(ast.parse(f.read_text())):
                mods = ([a.name for a in n.names] if isinstance(n, ast.Import)
                        else [n.module or ""] if isinstance(n, ast.ImportFrom) else [])
                for m in mods:
                    self.assertNotIn(m.split(".")[0], {"main", "telethon", "ares_shadow", "ares_osint", "ares_decisions",
                                                       "client_state", "scout"}, f"{f.name}: {m}")
        for f in (ROOT / "ares_osint").glob("*.py"):
            self.assertNotIn("sociopath", f.read_text().lower(), f.name)
        self.assertNotIn("sociopath", (ROOT / "scout.py").read_text().lower())
