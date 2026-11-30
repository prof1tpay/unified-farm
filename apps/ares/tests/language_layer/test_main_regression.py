"""Static regression checks on the live pipeline file. main.py is never imported (it opens the Telegram session)."""
import ast
import glob
import os
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
MAIN = os.path.join(ROOT, "main.py")


def src():
    with open(MAIN, encoding="utf-8") as f:
        return f.read()


class MainRegressionTest(unittest.TestCase):
    def test_main_compiles(self):
        ast.parse(src())

    def test_hooks_present_exactly_once(self):
        s = src()
        self.assertEqual(s.count("_lang_layer.apply_prompt("), 1)
        self.assertEqual(s.count("_lang_layer.process_reply("), 1)
        self.assertEqual(s.count("import language_layer as _lang_layer"), 1)

    def test_guarded_import_cannot_block_startup(self):
        s = src()
        i = s.index("import language_layer as _lang_layer")
        self.assertIn("except Exception", s[i:i + 200])
        self.assertIn("_lang_layer = None", s[i:i + 250])

    def test_hook_order_in_pipeline(self):
        s = src()
        idx = lambda needle, start=0: s.index(needle, start)
        gen = idx("reply, used_model, used_fallback = await generate_ai_reply(")
        role = idx("if check_role_break(reply):", gen)
        hook = idx("_lang_layer.process_reply(", role)
        strip = idx("reply = strip_emojis(reply, allow_heart=not _heart_already_sent)", hook)
        punct = idx("reply = fix_punctuation(reply)", strip)
        osint = idx("sanitize_response(reply)", punct)
        send = idx("await send_humanized(", osint)
        self.assertTrue(gen < role < hook < strip < punct < osint < send)

    def test_prompt_hook_after_final_prompt_assembly(self):
        s = src()
        onboarding = s.index("system = system + onboarding_block")
        hook = s.index("_lang_layer.apply_prompt(", onboarding)
        router_log = s.index('"Router: user=%s regime=%s model=%s stage=%s reason=%s"', hook)
        gen = s.index("reply, used_model, used_fallback = await generate_ai_reply(", router_log)
        self.assertTrue(onboarding < hook < router_log < gen)

    def test_existing_guards_untouched(self):
        s = src()
        for needle in ["def strip_emojis(", "def fix_punctuation(", "def check_role_break(",
                       "check_osint_leak(reply, user.osint_data)", "async def send_humanized(",
                       "Responde SIEMPRE en español mexicano", "_FOLLOWUP_TEXTS = {"]:
            self.assertIn(needle, s, needle)

    def test_diff_against_backup_is_additions_only(self):
        backups = sorted(glob.glob(os.path.join(ROOT, "main.py.bak_language_layer_*")))
        if not backups:
            self.skipTest("backup not present")
        with open(backups[-1], encoding="utf-8") as f:
            old = f.read().splitlines()
        new = src().splitlines()
        import difflib
        removed = [l for l in difflib.unified_diff(old, new, lineterm="", n=0) if l.startswith("-") and not l.startswith("---")]
        # phase 5F rewrote exactly these lines of the send path; phase 5M changed the 8 send calls of the follow-up / fixed-trigger branches
        # only to keep their result (`x = await <same call>`); everything else is still additions-only
        # (a former '-            )' diff-alignment artefact vanished when ares_auth lines shifted the alignment; it was of the added `decision_id=_decision_id,` kwarg line)
        allowed = ["-async def send_humanized(event, text, user_id):", "-            await event.reply(part)",
                   "-                                    await event.reply(", "-                                await event.reply(license_text)",
                   "-                            await event.reply(license_text)", "-                        await event.reply(fixed_reply)",
                   "-                        await client.send_file(", "-                    await client.send_message(user.id, text)",
                   "-                    await client.send_message(user.id, text)", "-                await client.send_message(user.id, text)",
                   "-    if not hmac.compare_digest(body.password.encode(), ADMIN_PASSWORD.encode()):",
                   "-    password: str = Field(..., min_length=1, max_length=128)", '-        await audit_log("login_failed_wrong_password", ip=ip)',
                   '-        raise HTTPException(status_code=401, detail="Wrong password")']  # admin auth: password check moved to ares_auth (stored hash + TOTP)
        # security fix: the public /api/control/* read endpoints gained `_=Depends(require_admin)` in their signatures
        allowed += ["-async def valeria40_intelligence():", "-async def valeria40_watchdog_api():", "-async def valeria40_ai_health_api():",
                    "-async def valeria40_funnel_api():", "-async def valeria40_experiments_api():", "-async def valeria40_decision_api():",
                    "-async def valeria40_client_api(chat_id: int):", "-async def valeria_41_control_tower():", "-async def valeria_41_watchdog():",
                    "-async def valeria_41_ai():", "-async def valeria_41_funnel():", "-async def valeria_41_experiments():"]
        self.assertEqual(sorted(removed), sorted(allowed))


if __name__ == "__main__":
    unittest.main()
