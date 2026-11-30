#!/usr/bin/env python3
"""
ARES foot-patch v1.0
Безопасный точечный патч main.py.
"""

import os
import sys
import ast
import shutil
import re
from datetime import datetime
from pathlib import Path

BASE_DIR = Path("/root/tg-neuro-bot")
MAIN_PY = BASE_DIR / "main.py"
BACKUP_DIR = BASE_DIR / "backups" / "code"


def log(msg, level="INFO"):
    prefix = {
        "INFO": "[i]",
        "OK": "[+]",
        "WARN": "[!]",
        "ERR": "[x]",
        "PATCH": "[~]",
    }.get(level, "[.]")
    print(f"{prefix} {msg}")


def fail(msg):
    log(msg, "ERR")
    sys.exit(1)


def make_backup():
    BACKUP_DIR.mkdir(parents=True, exist_ok=True)
    ts = datetime.now().strftime("%Y%m%d_%H%M%S")
    backup_path = BACKUP_DIR / f"main.py.{ts}.bak"
    shutil.copy2(MAIN_PY, backup_path)
    log(f"Backup created: {backup_path}", "OK")
    return backup_path


def check_syntax(path):
    try:
        source = path.read_text(encoding="utf-8")
        ast.parse(source)
        return True, None
    except SyntaxError as e:
        return False, str(e)


def restore_backup(backup_path):
    shutil.copy2(backup_path, MAIN_PY)
    log(f"Restored from {backup_path}", "WARN")


def patch_1_dedup_analyst_check(text):
    pattern = (
        "    # Analyst is read-only and must never answer a customer.\n"
        "    if regime == MODE_ANALYST:\n"
        "        regime = MODE_CASUAL\n"
        "        system, model = get_ai_config(regime)\n"
        "\n"
        "    # Analyst is read-only and must never answer a customer.\n"
        "    if regime == MODE_ANALYST:\n"
        "        regime = MODE_CASUAL\n"
        "        system, model = get_ai_config(regime)\n"
        "\n"
        "    # Analyst is read-only and must never answer a customer.\n"
        "    if regime == MODE_ANALYST:\n"
        "        regime = MODE_CASUAL\n"
        "        system, model = get_ai_config(regime)\n"
    )
    replacement = (
        "    # Analyst is read-only and must never answer a customer.\n"
        "    if regime == MODE_ANALYST:\n"
        "        regime = MODE_CASUAL\n"
        "        system, model = get_ai_config(regime)\n"
    )
    count = text.count(pattern)
    if count == 0:
        log("PATCH 1: pattern not found - skip", "WARN")
        return text, False
    text = text.replace(pattern, replacement, 1)
    log(f"PATCH 1: removed {count - 1} duplicate blocks", "PATCH")
    return text, True


def patch_2_record_ai_call_error(text):
    old = (
        "                    error=error[:1000] if error else None,\n"
        "                    flow_version=flow_version,\n"
    )
    new = (
        "                    error=(str(error)[:1000] if error else None),\n"
        "                    flow_version=flow_version,\n"
    )
    if old not in text:
        log("PATCH 2: pattern not found - skip", "WARN")
        return text, False
    text = text.replace(old, new, 1)
    log("PATCH 2: error cast to str()", "PATCH")
    return text, True


def patch_3_login_attempts_leak(text):
    old = (
        "def check_login_rate(ip: str) -> bool:\n"
        "    now = time.monotonic()\n"
        "    attempts = _login_attempts.get(ip, [])\n"
        "    attempts = [t for t in attempts if now - t < 60]\n"
        "    for key in list(_login_attempts.keys()):\n"
        "        if len(_login_attempts.get(key, [])) > 0:\n"
        "            _login_attempts[key] = [t for t in _login_attempts[key] if now - t < 60]\n"
        "        if not _login_attempts.get(key, []):\n"
        "            del _login_attempts[key]\n"
        "    if len(attempts) >= 5:\n"
        "        return False\n"
        "    attempts.append(now)\n"
        "    _login_attempts[ip] = attempts\n"
        "    return True\n"
    )
    new = (
        "MAX_LOGIN_ATTEMPTS_TRACKED = 10000\n"
        "\n"
        "def check_login_rate(ip: str) -> bool:\n"
        "    now = time.monotonic()\n"
        "\n"
        "    if len(_login_attempts) > MAX_LOGIN_ATTEMPTS_TRACKED:\n"
        "        cutoff = now - 60\n"
        "        for key in list(_login_attempts.keys()):\n"
        "            _login_attempts[key] = [\n"
        "                t for t in _login_attempts[key] if t > cutoff\n"
        "            ]\n"
        "            if not _login_attempts[key]:\n"
        "                del _login_attempts[key]\n"
        "        if len(_login_attempts) > MAX_LOGIN_ATTEMPTS_TRACKED:\n"
        "            excess = len(_login_attempts) - MAX_LOGIN_ATTEMPTS_TRACKED\n"
        "            for key in list(_login_attempts.keys())[:excess]:\n"
        "                del _login_attempts[key]\n"
        "\n"
        "    attempts = _login_attempts.get(ip, [])\n"
        "    attempts = [t for t in attempts if now - t < 60]\n"
        "\n"
        "    if len(attempts) >= 5:\n"
        "        _login_attempts[ip] = attempts\n"
        "        return False\n"
        "\n"
        "    attempts.append(now)\n"
        "    _login_attempts[ip] = attempts\n"
        "    return True\n"
    )
    if old not in text:
        log("PATCH 3: pattern not found - skip", "WARN")
        return text, False
    text = text.replace(old, new, 1)
    log("PATCH 3: _login_attempts protected from leak", "PATCH")
    return text, True


def patch_4_finance_fx_zero_rate(text):
    old = (
        "    if fx is None or not fx.rate or fx.rate <= 0:\n"
        "        return {\n"
        '            "ok": False,\n'
        '            "amount_usd": None,\n'
        '            "rate": None,\n'
        '            "currency": currency,\n'
        '            "error": "FX_RATE_MISSING",\n'
        "        }\n"
        "\n"
        "    rate = float(fx.rate)\n"
    )
    new = (
        "    if fx is None or fx.rate is None:\n"
        "        return {\n"
        '            "ok": False,\n'
        '            "amount_usd": None,\n'
        '            "rate": None,\n'
        '            "currency": currency,\n'
        '            "error": "FX_RATE_MISSING",\n'
        "        }\n"
        "\n"
        "    rate = float(fx.rate)\n"
        "\n"
        "    if rate <= 0:\n"
        "        logger.warning(\n"
        '            "FINANCE FX: invalid rate=%s for %s on %s",\n'
        "            rate, currency, operation_date,\n"
        "        )\n"
        "        return {\n"
        '            "ok": False,\n'
        '            "amount_usd": None,\n'
        '            "rate": None,\n'
        '            "currency": currency,\n'
        '            "error": "FX_RATE_INVALID",\n'
        "        }\n"
    )
    if old not in text:
        log("PATCH 4: pattern not found - skip", "WARN")
        return text, False
    text = text.replace(old, new, 1)
    log("PATCH 4: FX rate protected from <= 0", "PATCH")
    return text, True


def patch_5_strip_emojis_variation(text):
    old = (
        '    result = "".join(out)\n'
        "\n"
        "    # Clean double spaces\n"
        '    while "  " in result:\n'
        '        result = result.replace("  ", " ")\n'
        "\n"
        "    return result.strip()\n"
    )
    new = (
        '    result = "".join(out)\n'
        "\n"
        '    result = result.replace("\\ufe0f", "").replace("\\u200d", "")\n'
        "\n"
        '    while "  " in result:\n'
        '        result = result.replace("  ", " ")\n'
        "\n"
        '    result = re.sub(r"\\s+([.,!?;:])", r"\\1", result)\n'
        "\n"
        "    return result.strip()\n"
    )
    if old not in text:
        log("PATCH 5: pattern not found - skip", "WARN")
        return text, False
    text = text.replace(old, new, 1)
    log("PATCH 5: strip_emojis cleans variation selectors", "PATCH")
    return text, True


def patch_8_usage_cost_safe(text):
    old = (
        '        raw_cost = usage.get("cost")\n'
        "\n"
        "        try:\n"
        "            cost = float(raw_cost or 0)\n"
        "        except (TypeError, ValueError):\n"
        "            cost = 0.0\n"
    )
    new = (
        '        raw_cost = usage.get("cost")\n'
        "\n"
        "        try:\n"
        "            cost = float(raw_cost) if raw_cost is not None else 0.0\n"
        "            if cost < 0:\n"
        "                cost = 0.0\n"
        "        except (TypeError, ValueError):\n"
        "            cost = 0.0\n"
    )
    if old not in text:
        log("PATCH 8: pattern not found - skip", "WARN")
        return text, False
    text = text.replace(old, new, 1)
    log("PATCH 8: cost protected from negative/invalid", "PATCH")
    return text, True


def main():
    log("=" * 60)
    log("ARES FOOT-PATCH v1.0")
    log("=" * 60)

    if not MAIN_PY.exists():
        fail(f"main.py not found: {MAIN_PY}")

    backup_path = make_backup()

    ok, err = check_syntax(MAIN_PY)
    if not ok:
        fail(f"main.py has syntax error BEFORE patch: {err}")
    log("Pre-check: syntax OK", "OK")

    original = MAIN_PY.read_text(encoding="utf-8")
    text = original
    applied = 0
    skipped = 0

    patches = [
        ("1", patch_1_dedup_analyst_check),
        ("2", patch_2_record_ai_call_error),
        ("3", patch_3_login_attempts_leak),
        ("4", patch_4_finance_fx_zero_rate),
        ("5", patch_5_strip_emojis_variation),
        ("8", patch_8_usage_cost_safe),
    ]

    for num, fn in patches:
        try:
            text, changed = fn(text)
            if changed:
                applied += 1
            else:
                skipped += 1
        except Exception as e:
            log(f"PATCH {num}: error - {e}", "ERR")
            skipped += 1

    if text == original:
        log("No patches applied. File unchanged.", "WARN")
        return

    tmp = MAIN_PY.with_suffix(".py.patched")
    tmp.write_text(text, encoding="utf-8")

    ok, err = check_syntax(tmp)
    if not ok:
        log(f"PATCHED file has syntax error: {err}", "ERR")
        log("Rolling back...", "WARN")
        tmp.unlink(missing_ok=True)
        restore_backup(backup_path)
        fail("Patch rolled back due to syntax error")

    log("Post-check: syntax OK", "OK")

    tmp.replace(MAIN_PY)
    log(f"Patch applied: {applied} patched, {skipped} skipped", "OK")

    old_lines = len(original.splitlines())
    new_lines = len(text.splitlines())
    log(f"Lines: {old_lines} -> {new_lines} ({new_lines - old_lines:+d})", "INFO")

    log("=" * 60)
    log("DONE. Restart: systemctl restart funnel-bot", "OK")
    log("=" * 60)


if __name__ == "__main__":
    main()
