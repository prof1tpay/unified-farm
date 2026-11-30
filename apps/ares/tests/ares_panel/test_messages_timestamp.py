"""/api/messages carries the dialog time the panel feed and activity chart need.
Additive: a new handler for the same path is registered before the original one (main.py stays additions-only)."""
import ast
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SRC = (ROOT / "main.py").read_text(encoding="utf-8")
TREE = ast.parse(SRC)


def _fn(name):
    return next(n for n in ast.walk(TREE) if isinstance(n, ast.AsyncFunctionDef) and n.name == name)


def _routes(path):
    out = []
    for n in TREE.body:
        if isinstance(n, ast.AsyncFunctionDef):
            for d in n.decorator_list:
                if ast.get_source_segment(SRC, d) == f'app.get("{path}")':
                    out.append(n.name)
    return out


class MessagesTimestamp(unittest.TestCase):
    def test_timed_handler_is_registered_first(self):
        self.assertEqual(_routes("/api/messages"), ["messages_with_time", "messages"])   # FastAPI serves the first match

    def test_admin_only_read_only_and_contract_kept(self):
        fn = _fn("messages_with_time")
        self.assertIn("require_admin", ast.get_source_segment(SRC, fn.args.defaults[0]))
        body = ast.get_source_segment(SRC, fn)
        self.assertIn("Dialog.created_at", body)
        self.assertIn('"timestamp": r[3].isoformat() if r[3] else None', body)
        for key in ('"chat_id": r[0]', '"role": r[1]', '"text": r[2]', ".order_by(Dialog.id.desc()).limit(100)"):
            self.assertIn(key, body)
        for w in ("insert(", "update(", "delete(", "commit"):
            self.assertNotIn(w, body)

    def test_original_handler_unchanged(self):
        body = ast.get_source_segment(SRC, _fn("messages"))
        self.assertIn('return [{"chat_id": r[0], "role": r[1], "text": r[2]} for r in rows]', body)
