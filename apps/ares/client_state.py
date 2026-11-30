"""Client State — единый объект контекста для ARES.

Собирает всё, что нужно для принятия решения:
- identity (кто лид)
- conversation (intent, sentiment, complexity, stage)
- osint (сигналы из OSINT)
- memory (факты из clients.memory)
- risk (только из postback — self_exclusion, minor)
"""

import re
from datetime import datetime
from typing import Optional


def _detect_intent(text: str) -> str:
    """Простой intent detection."""
    if not text:
        return "unknown"
    t = text.lower()
    if any(w in t for w in ["hola", "buenas", "qué tal", "que tal"]):
        return "greeting"
    if "?" in t or any(w in t for w in ["cómo", "qué", "cuándo", "dónde", "por qué"]):
        return "question"
    if any(w in t for w in ["no quiero", "no puedo", "miedo", "estafa", "scam"]):
        return "objection"
    if any(w in t for w in ["sí", "dale", "vamos", "quiero", "ok"]):
        return "ready"
    return "statement"


def _detect_sentiment(text: str) -> float:
    """Простой sentiment (0.0 - 1.0)."""
    if not text:
        return 0.5
    t = text.lower()
    positive = ["bien", "genial", "gracias", "bueno", "padre", "chido"]
    negative = ["mal", "molesto", "odio", "puta", "joder", "estafa"]
    pos = sum(1 for w in positive if w in t)
    neg = sum(1 for w in negative if w in t)
    if pos > neg:
        return 0.7
    if neg > pos:
        return 0.3
    return 0.5


def _score_complexity(text: str) -> float:
    """Оценка сложности сообщения (0.0 - 1.0)."""
    if not text:
        return 0.0
    score = 0
    score += min(len(text) // 200, 3)
    score += min(text.count("?"), 3)
    score += 1 if len(text) > 500 else 0
    return min(score / 7, 1.0)


def build_client_state(
    user,
    history: list = None,
    osint_signals: dict = None,
    memory: dict = None,
) -> dict:
    """Собрать единый ClientState.
    
    Args:
        user: SQLAlchemy User object
        history: список сообщений [{"role": "user", "content": "..."}]
        osint_signals: user.osint_signals (dict)
        memory: clients.memory (dict)
    
    Returns:
        Единый объект state со всеми полями
    """
    history = history or []
    osint_signals = osint_signals or {}
    memory = memory or {}
    
    # Последнее сообщение пользователя
    last_user_msg = ""
    for h in reversed(history):
        if h.get("role") == "user":
            last_user_msg = h.get("content", "")
            break
    
    # Собираем state
    state = {
        "user_id": user.id,
        "stage": user.stage or "new",
        "regime": user.regime or "casual",
        
        # === IDENTITY ===
        "identity": {
            "username": getattr(user, "username", None),
            "name": getattr(user, "first_name", None),
            "region": osint_signals.get("region", "?"),
        },
        
        # === CONVERSATION ===
        "conversation": {
            "intent": _detect_intent(last_user_msg),
            "sentiment": _detect_sentiment(last_user_msg),
            "complexity": _score_complexity(last_user_msg),
            "messages_count": len(history),
            "last_message": last_user_msg[:500] if last_user_msg else "",
        },
        
        # === OSINT ===
        "osint": {
            "is_gamer": osint_signals.get("is_gamer", False),
            "has_gambling_breach": osint_signals.get("has_gambling_breach", False),
            "priority": osint_signals.get("priority", "LOW"),
            "digital_footprint": osint_signals.get("digital_footprint_score", 0),
            "telegram_profile": osint_signals.get("telegram_profile") or {},
        },
        
        # === MEMORY ===
        "memory": {
            "name": memory.get("name"),
            "work": memory.get("work"),
            "city": memory.get("origin"),
            "concerns": memory.get("concerns"),
            "trust_level": memory.get("trust_level"),
        },
        
        # === RISK (только из postback) ===
        "risk": {
            "self_exclusion": getattr(user, "self_excluded", False),
            "minor": getattr(user, "is_minor", False),
        },
        
        # === META ===
        "updated_at": datetime.utcnow().isoformat(),
    }
    
    return state


def state_to_prompt_block(state: dict) -> str:
    """Превратить state в текстовый блок для промпта."""
    osint = state.get("osint", {})
    memory = state.get("memory", {})
    
    block = f"""
[КЛИЕНТ — внутренний контекст, НЕ упоминать вслух]
Имя: {memory.get('name') or 'неизвестно'}
Работа: {memory.get('work') or 'неизвестно'}
Город: {memory.get('city') or osint.get('region', '?')}
Геймер: {osint.get('is_gamer', False)}
Приоритет: {osint.get('priority', 'LOW')}

Стадия: {state.get('stage', 'new')}
Интент: {state.get('conversation', {}).get('intent', 'unknown')}
Тон: {state.get('conversation', {}).get('sentiment', 0.5):.2f}
"""
    return block.strip()


if __name__ == "__main__":
    # Тест
    class FakeUser:
        id = 7771030657
        username = "D3S1REE9"
        first_name = "omnislasheee"
        stage = "new"
        regime = "casual"
        self_excluded = False
        is_minor = False
    
    history = [
        {"role": "user", "content": "Hola, cómo estás?"},
        {"role": "assistant", "content": "Bien, ¿y tú?"},
    ]
    osint_signals = {
        "is_gamer": True,
        "priority": "HIGH",
        "region": "MX",
        "digital_footprint_score": 99,
    }
    memory = {
        "name": "Juan",
        "work": "plomero",
        "origin": "CDMX",
    }
    
    state = build_client_state(FakeUser(), history, osint_signals, memory)
    
    import json
    print(json.dumps(state, indent=2, ensure_ascii=False))
    print("\n=== PROMPT BLOCK ===")
    print(state_to_prompt_block(state))
