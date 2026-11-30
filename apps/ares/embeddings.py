"""Vector memory for ARES — pgvector + OpenRouter embeddings."""

import os
import aiohttp
import asyncpg
from typing import Optional

OPENROUTER_KEY = os.getenv("OPENROUTER_API_KEY") or os.getenv("LLM_API_KEY")
EMBED_MODEL = "nvidia/llama-nemotron-embed-vl-1b-v2:free"
EMBED_URL = "https://openrouter.ai/api/v1/embeddings"
_raw_db_url = os.getenv("DATABASE_URL") or "postgresql://valeria:oLLigopolia735!@localhost:5432/valeria_bot"
DATABASE_URL = _raw_db_url.replace("postgresql+asyncpg://", "postgresql://").replace("postgres+asyncpg://", "postgres://") or "postgresql://valeria:oLLigopolia735!@localhost:5432/valeria_bot"


async def get_embedding(text: str) -> list:
    """Get embedding via OpenRouter."""
    async with aiohttp.ClientSession() as session:
        async with session.post(
            EMBED_URL,
            headers={"Authorization": f"Bearer {OPENROUTER_KEY}"},
            json={"model": EMBED_MODEL, "input": text[:8000]}
        ) as resp:
            data = await resp.json()
            if "data" not in data:
                raise RuntimeError(f"Embedding failed: {data}")
            return data["data"][0]["embedding"]


async def save_dialog_embedding(lead_id: str, stage: str, outcome: str, text: str):
    """Save dialog + embedding to pgvector."""
    emb = await get_embedding(text)
    emb_str = "[" + ",".join(str(x) for x in emb) + "]"
    conn = await asyncpg.connect(DATABASE_URL)
    try:
        await conn.execute(
            """INSERT INTO dialog_embeddings (lead_id, stage, outcome, embedding, text)
               VALUES ($1, $2, $3, $4::vector, $5)""",
            lead_id, stage, outcome, emb_str, text
        )
    finally:
        await conn.close()


async def find_similar_dialogs(query: str, limit: int = 5, outcome_filter: Optional[str] = None) -> list:
    """Find similar dialogs by cosine similarity."""
    emb = await get_embedding(query)
    emb_str = "[" + ",".join(str(x) for x in emb) + "]"
    conn = await asyncpg.connect(DATABASE_URL)
    try:
        sql = """SELECT lead_id, stage, outcome, text,
                        1 - (embedding <=> $1::vector) AS similarity
                 FROM dialog_embeddings"""
        params = [emb_str]
        if outcome_filter:
            sql += " WHERE outcome = $2"
            params.append(outcome_filter)
        sql += f" ORDER BY embedding <=> $1::vector LIMIT ${len(params) + 1}"
        params.append(limit)
        rows = await conn.fetch(sql, *params)
        return [dict(r) for r in rows]
    finally:
        await conn.close()
