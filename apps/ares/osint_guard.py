"""Anti-Leak: гарантирует, что Valeria не упоминает OSINT-данные в диалоге."""

import re
from typing import Optional


# Сервисы, которые NUNCA нельзя упоминать вслух
FORBIDDEN_SERVICES = {
    "steam", "twitch", "discord", "instagram", "twitter", "x.com",
    "reddit", "tiktok", "facebook", "vk", "youtube",
    "caliente", "bet365", "betway", "1xbet", "betano",
    "telcel", "movistar", "att", "verizon"
}

# Фразы-маркеры утечки
LEAK_PHRASES = [
    "я вижу", "я знаю", "мне известно", "vi que", "sé que",
    "me dijeron", "me consta", "i see", "i know", "i noticed",
    "утечка", "breach", "база", "слив", "database"
]


def check_osint_leak(response: str, osint_data: Optional[dict] = None) -> bool:
    """
    Проверяет, не упомянула ли Valeria OSINT-данные.
    
    Returns:
        True — утечка найдена (нужно перегенерировать)
        False — всё чисто
    """
    if not response:
        return False

    response_lower = response.lower()

    # 1. Проверка фраз-маркеров
    for phrase in LEAK_PHRASES:
        if phrase in response_lower:
            return True

    # 2. Проверка сервисов
    for service in FORBIDDEN_SERVICES:
        # Ищем как отдельное слово
        if re.search(r'\b' + re.escape(service) + r'\b', response_lower):
            return True

    # 3. Проверка точных значений из osint_data
    if osint_data:
        for key, value in osint_data.items():
            if isinstance(value, str) and len(value) > 3:
                if value.lower() in response_lower:
                    return True
            elif isinstance(value, list):
                for item in value:
                    if isinstance(item, str) and len(item) > 3:
                        if item.lower() in response_lower:
                            return True

    return False


def sanitize_response(response: str) -> str:
    """Заменяет запрещённые фразы на нейтральные."""
    replacements = {
        "vi que": "me parece que",
        "sé que": "creo que",
        "я вижу": "мне кажется",
        "я знаю": "предполагаю",
    }
    result = response
    for old, new in replacements.items():
        # Регистронезависимая замена
        import re as _re
        pattern = _re.compile(_re.escape(old), _re.IGNORECASE)
        result = pattern.sub(new, result)
    return result


# Тесты при прямом запуске
if __name__ == "__main__":
    # Тест 1: чисто
    assert check_osint_leak("Hola, ¿cómo estás?") == False

    # Тест 2: сервис
    assert check_osint_leak("Vi que juegas en Steam") == True
    assert check_osint_leak("Conozco tu cuenta de Caliente") == True

    # Тест 3: фраза-маркер
    assert check_osint_leak("Sé que tienes cuenta") == True
    assert check_osint_leak("Я знаю, что ты из Мехико") == True

    # Тест 4: точные данные
    osint = {"phone": "+525512345678"}
    assert check_osint_leak("Tu número es +525512345678", osint) == True

    # Тест 5: sanitize
    assert "me parece que" in sanitize_response("Vi que juegas")

    print("ALL TESTS PASSED")
