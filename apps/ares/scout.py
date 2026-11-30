"""OSINT scout for ARES — collects public signals about leads."""

import asyncio
import re
import aiohttp
from typing import Optional


async def check_holehe(email: str) -> list:
    """Holehe: check email registration on 120+ services."""
    try:
        proc = await asyncio.create_subprocess_exec(
            "holehe", email, "--no-color",
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE
        )
        stdout, _ = await asyncio.wait_for(proc.communicate(), timeout=90)
        lines = stdout.decode().strip().split("\n")
        results = []
        for l in lines:
            m = re.match(r'\[(x|\+)\]\s*(.+)', l.strip())
            if m:
                results.append(m.group(2).strip())
        return results
    except (asyncio.TimeoutError, FileNotFoundError, Exception):
        return []


async def check_hibp(email: str) -> list:
    """HIBP: check email in known breaches (free endpoint)."""
    try:
        url = f"https://haveibeenpwned.com/api/v3/breachedaccount/{email}?truncateResponse=true"
        headers = {"User-Agent": "ARES-OSINT/1.0"}
        async with aiohttp.ClientSession() as session:
            async with session.get(url, headers=headers, timeout=aiohttp.ClientTimeout(total=10)) as resp:
                if resp.status == 200:
                    data = await resp.json()
                    return [b.get("Name", "") for b in data]
                return []
    except Exception:
        return []


async def check_phone(phone: str) -> dict:
    """Phone: basic country detection by code."""
    try:
        country_code = phone[1:3] if phone.startswith("+") else "??"
        country_map = {
            "52": "MX", "1": "US", "44": "GB", "7": "RU",
            "49": "DE", "33": "FR", "34": "ES", "39": "IT"
        }
        return {
            "country": country_map.get(country_code, "??"),
            "phone": phone,
            "raw_code": country_code
        }
    except Exception:
        return {}


async def check_telegram_username(client, username: str) -> dict:
    """Extract full Telegram profile: name, bio, email, phone."""
    try:
        entity = await client.get_entity(username)
        
        bio = getattr(entity, "about", "") or ""
        
        email_match = re.search(r"[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}", bio)
        phone_match = re.search(r"\+?\d[\d\s\-\(\)]{7,}", bio)
        
        return {
            "id": getattr(entity, "id", None),
            "first_name": getattr(entity, "first_name", None),
            "last_name": getattr(entity, "last_name", None),
            "username": getattr(entity, "username", None),
            "bio": bio[:500] if bio else None,
            "email_in_bio": email_match.group(0) if email_match else None,
            "phone_in_bio": phone_match.group(0) if phone_match else None,
            "has_photo": bool(getattr(entity, "photo", None)),
            "is_bot": getattr(entity, "bot", False),
            "is_verified": getattr(entity, "verified", False),
        }
    except Exception as e:
        return {"error": str(e)}


async def check_sherlock(username: str) -> list:
    """Sherlock: search username on 400+ sites."""
    try:
        proc = await asyncio.create_subprocess_exec(
            "sherlock", username, "--print-found", "--timeout", "10",
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE
        )
        stdout, _ = await asyncio.wait_for(proc.communicate(), timeout=120)
        lines = stdout.decode().strip().split("\n")
        results = []
        for l in lines:
            m = re.match(r'\[\+\]\s*([^:]+):\s*(.+)', l.strip())
            if m:
                results.append({"site": m.group(1).strip(), "url": m.group(2).strip()})
        return results
    except (asyncio.TimeoutError, FileNotFoundError, Exception):
        return []


async def check_linkedin_google(username: str) -> dict:
    """Поиск LinkedIn-профиля через Google search."""
    if not username:
        return {}
    try:
        import aiohttp
        query = f"site:linkedin.com/in {username}"
        url = f"https://html.duckduckgo.com/html/?q={query}"
        headers = {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        }
        async with aiohttp.ClientSession() as session:
            async with session.get(url, headers=headers, timeout=10) as resp:
                html = await resp.text()
                import re
                matches = re.findall(r'https://[a-z]{2,3}\.linkedin\.com/in/[\w-]+', html)
                if matches:
                    return {"platform": "linkedin", "url": matches[0], "found": True}
        return {"platform": "linkedin", "found": False}
    except Exception as e:
        return {"platform": "linkedin", "error": str(e)}


async def check_facebook_google(username: str) -> dict:
    """Поиск Facebook-профиля через Google search."""
    if not username:
        return {}
    try:
        import aiohttp
        query = f"site:facebook.com {username}"
        url = f"https://html.duckduckgo.com/html/?q={query}"
        headers = {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        }
        async with aiohttp.ClientSession() as session:
            async with session.get(url, headers=headers, timeout=10) as resp:
                html = await resp.text()
                import re
                matches = re.findall(r'https://[a-z]{2,3}\.facebook\.com/[\w\.-]+', html)
                if matches:
                    return {"platform": "facebook", "url": matches[0], "found": True}
        return {"platform": "facebook", "found": False}
    except Exception as e:
        return {"platform": "facebook", "error": str(e)}


async def check_tinder_google(username: str) -> dict:
    """Поиск Tinder-профиля через Google search (ограничено)."""
    if not username:
        return {}
    try:
        import aiohttp
        query = f"site:tinder.com {username}"
        url = f"https://html.duckduckgo.com/html/?q={query}"
        headers = {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        }
        async with aiohttp.ClientSession() as session:
            async with session.get(url, headers=headers, timeout=10) as resp:
                html = await resp.text()
                import re
                matches = re.findall(r'https://tinder\.com/[\w-]+', html)
                if matches:
                    return {"platform": "tinder", "url": matches[0], "found": True}
        return {"platform": "tinder", "found": False}
    except Exception as e:
        return {"platform": "tinder", "error": str(e)}


async def collect_osint(
    email: Optional[str] = None,
    phone: Optional[str] = None,
    username: Optional[str] = None,
    client=None,
) -> dict:
    """Collect OSINT data in parallel with timeouts."""
    result = {
        "email_services": [],
        "breaches": [],
        "phone": {},
        "username_profiles": [],
        "telegram_profile": {},
        "linkedin_profile": {},
        "facebook_profile": {},
        "tinder_profile": {},
        "errors": []
    }

    tasks = []
    if email:
        tasks.append(("holehe", check_holehe(email)))
        tasks.append(("hibp", check_hibp(email)))
    if phone:
        tasks.append(("phone", check_phone(phone)))
    if username:
        tasks.append(("sherlock", check_sherlock(username)))
        if client is not None:
            tasks.append(("telegram", check_telegram_username(client, username)))
        tasks.append(("linkedin", check_linkedin_google(username)))
        tasks.append(("facebook", check_facebook_google(username)))
        tasks.append(("tinder", check_tinder_google(username)))

    if not tasks:
        return result

    gathered = await asyncio.gather(*[t[1] for t in tasks], return_exceptions=True)

    for (name, _), res in zip(tasks, gathered):
        if isinstance(res, Exception):
            result["errors"].append(f"{name}: {res}")
            continue
        if name == "holehe":
            result["email_services"] = res
        elif name == "hibp":
            result["breaches"] = res
        elif name == "phone":
            result["phone"] = res
        elif name == "sherlock":
            result["username_profiles"] = res
        elif name == "telegram":
            result["telegram_profile"] = res
        elif name == "linkedin":
            result["linkedin_profile"] = res
        elif name == "facebook":
            result["facebook_profile"] = res
        elif name == "tinder":
            result["tinder_profile"] = res

    return result


if __name__ == "__main__":
    import json
    r = asyncio.run(collect_osint("test@gmail.com", "+525512345678", "testuser"))
    print(json.dumps(r, indent=2, ensure_ascii=False))
