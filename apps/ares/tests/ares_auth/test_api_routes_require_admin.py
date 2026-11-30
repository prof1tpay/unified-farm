"""Every /api route declared in main.py requires the admin session, except an explicit list of public receivers.

Regression: the VALERIA 4.0 / 4.1 read endpoints under /api/control/* were public (HTTP 200 without a token, also through the
public reverse proxy) and /api/control/client-intelligence/{chat_id} returned per-client stage, objections and conversion
probability for any enumerable chat id."""
import ast
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
PUBLIC = {  # receivers that must stay reachable without an admin session (own signatures / rate limits / login itself)
    ("POST", "/api/attribution/click"), ("POST", "/api/attribution/bind"), ("POST", "/api/postback"), ("POST", "/api/auth/login"),
}


def _routes():
    tree = ast.parse((ROOT / "main.py").read_text())
    for fn in ast.walk(tree):
        if not isinstance(fn, (ast.AsyncFunctionDef, ast.FunctionDef)):
            continue
        for d in fn.decorator_list:
            if (isinstance(d, ast.Call) and getattr(d.func, "attr", "") in ("get", "post", "put", "patch", "delete")
                    and getattr(d.func.value, "id", "") == "app" and d.args and isinstance(d.args[0], ast.Constant)
                    and str(d.args[0].value).startswith("/api/")):
                yield d.func.attr.upper(), d.args[0].value, fn, d


def _guarded(fn, deco) -> bool:
    if any(k.arg == "dependencies" for k in deco.keywords):
        return True
    defaults = list(fn.args.defaults) + [x for x in fn.args.kw_defaults if x is not None]
    return any(isinstance(x, ast.Call) and getattr(x.func, "id", "") == "Depends" and x.args
               and getattr(x.args[0], "id", "") == "require_admin" for x in defaults)


class TestApiRoutesRequireAdmin(unittest.TestCase):
    def test_every_non_public_api_route_depends_on_require_admin(self):
        open_routes = sorted((m, p) for m, p, fn, d in _routes() if not _guarded(fn, d) and (m, p) not in PUBLIC)
        self.assertEqual(open_routes, [])

    def test_control_endpoints_are_guarded(self):
        control = [(m, p) for m, p, fn, d in _routes() if p.startswith("/api/control/") and _guarded(fn, d)]
        self.assertGreaterEqual(len(control), 13)   # overview + 7 VALERIA 4.0 + 5 VALERIA 4.1 tower routes
        self.assertIn(("GET", "/api/control/client-intelligence/{chat_id}"), control)
        self.assertIn(("GET", "/api/control/intelligence"), control)

    def test_public_list_is_not_stale(self):
        declared = {(m, p) for m, p, fn, d in _routes()}
        self.assertEqual(PUBLIC - declared, set())


if __name__ == "__main__":
    unittest.main()
