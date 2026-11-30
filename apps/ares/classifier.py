"""Classifier: превращает OSINT-данные в сигналы для ARES."""

from typing import Optional


GAMING_KEYWORDS = ("steam", "twitch", "discord", "osu", "riot", "epicgames", "valorant", "wowhead", "blizzard", "battle.net", "xbox", "playstation", "nintendo", "gamer", "gamespot", "ign.com", "clashfarmer", "faceit", "esea", "leetify")
GAMBLING_KEYWORDS = ("caliente", "bet365", "betway", "1xbet", "betano", "pokerstars", "casino", "poker", "betting", "gambl", "sportsbet", "williamhill")


def classify_osint(osint_data: Optional[dict]) -> dict:
    """Превращает OSINT-данные в сигналы для роутинга и тактики."""
    if not osint_data:
        return {
            "is_gamer": False, "has_gambling_breach": False,
            "region": "??", "digital_footprint_score": 0,
            "priority": "LOW", "recommended_mode": "casual",
            "recommended_model": "A1", "paranoid_flag": False
        }

    email_services = [s.lower() for s in osint_data.get("email_services", [])]
    breaches = [b.lower() for b in osint_data.get("breaches", [])]
    phone = osint_data.get("phone", {})
    username_profiles = osint_data.get("username_profiles", [])

    profile_sites = [p.get("site", "").lower() for p in username_profiles if isinstance(p, dict)]
    all_services = email_services + profile_sites
    is_gamer = any(
        any(kw in svc for kw in GAMING_KEYWORDS)
        for svc in all_services
    )
    has_gambling_breach = (
        any(any(kw in b for kw in GAMBLING_KEYWORDS) for b in breaches)
        or any(any(kw in svc for kw in GAMBLING_KEYWORDS) for svc in all_services)
    )
    region = phone.get("country", "??")
    digital_footprint_score = len(email_services) + len(username_profiles)

    if digital_footprint_score >= 20:
        priority = "HIGH"
    elif digital_footprint_score >= 5:
        priority = "MEDIUM"
    else:
        priority = "LOW"

    if has_gambling_breach or is_gamer:
        recommended_mode, recommended_model = "agent", "A2"
    elif priority == "HIGH":
        recommended_mode, recommended_model = "casual", "A2"
    else:
        recommended_mode, recommended_model = "casual", "A1"

    paranoid_flag = (len(email_services) == 0 and len(username_profiles) == 0)

    return {
        "is_gamer": is_gamer,
        "has_gambling_breach": has_gambling_breach,
        "region": region,
        "digital_footprint_score": digital_footprint_score,
        "priority": priority,
        "recommended_mode": recommended_mode,
        "recommended_model": recommended_model,
        "paranoid_flag": paranoid_flag
    }


if __name__ == "__main__":
    test_osint = {
        "email_services": ["instagram", "twitter", "steam"],
        "breaches": ["Caliente.mx 2023"],
        "phone": {"country": "MX", "phone": "+525512345678"},
        "username_profiles": [
            {"site": "Twitch", "url": "..."},
            {"site": "VK", "url": "..."}
        ]
    }
    signals = classify_osint(test_osint)
    import json
    print(json.dumps(signals, indent=2))
    assert signals["is_gamer"] == True
    assert signals["has_gambling_breach"] == True
    assert signals["region"] == "MX"
    assert signals["priority"] == "MEDIUM"
    assert signals["recommended_model"] == "A2"
    print("ALL TESTS PASSED")
