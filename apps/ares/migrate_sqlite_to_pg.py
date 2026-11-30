import asyncio
import sqlite3
from datetime import datetime
from dotenv import load_dotenv
import os

from sqlalchemy import text
from sqlalchemy.ext.asyncio import create_async_engine

load_dotenv("/root/tg-neuro-bot/.env")

PG_URL = os.getenv("DATABASE_URL")
SQLITE_PATH = "/root/tg-neuro-bot/data/funnel.db"

TABLES = [
    "users",
    "dialogs",
    "postback_events",
    "bot_state",
    "admin_sessions",
    "audit_logs",
    "processed_updates",
]

# Значения для колонок, которые появились в новой версии бота
DEFAULTS = {
    "users": {
        "regime": "casual",
        "stage": "new",
        "blocked": False,
        "manual_mode": False,
        "tags": None,
        "priority": 0,
    }
}

BOOLEAN_COLUMNS = {
    "users": {"blocked", "manual_mode"},
}

DATETIME_COLUMNS = {
    "users": {"created_at", "last_message_at"},
    "dialogs": {"created_at"},
    "postback_events": {"created_at"},
    "admin_sessions": {"created_at", "expires_at"},
    "audit_logs": {"created_at"},
    "processed_updates": {"created_at"},
}


def convert_value(table, column, value):
    if value is None:
        return DEFAULTS.get(table, {}).get(column)

    if column in BOOLEAN_COLUMNS.get(table, set()):
        return bool(value)

    if column in DATETIME_COLUMNS.get(table, set()):
        if isinstance(value, datetime):
            return value

        if isinstance(value, str):
            value = value.strip()

            if not value:
                return None

            try:
                return datetime.fromisoformat(value)
            except ValueError:
                formats = [
                    "%Y-%m-%d %H:%M:%S.%f",
                    "%Y-%m-%d %H:%M:%S",
                ]

                for fmt in formats:
                    try:
                        return datetime.strptime(value, fmt)
                    except ValueError:
                        pass

                raise ValueError(
                    f"Не удалось распознать дату: "
                    f"{table}.{column} = {value!r}"
                )

    return value


async def main():
    print("=== SQLite → PostgreSQL migration ===")
    print()

    sqlite_db = sqlite3.connect(SQLITE_PATH)
    sqlite_db.row_factory = sqlite3.Row

    pg_engine = create_async_engine(
        PG_URL,
        pool_pre_ping=True,
    )

    try:
        async with pg_engine.begin() as pg:

            for table in TABLES:
                print(f"=== {table} ===")

                rows = sqlite_db.execute(
                    f'SELECT * FROM "{table}"'
                ).fetchall()

                print(f"SQLite: {len(rows)} rows")

                if not rows:
                    print("Nothing to migrate")
                    print()
                    continue

                # Колонки, реально существующие в SQLite
                sqlite_columns = list(rows[0].keys())

                # Получаем колонки PostgreSQL
                result = await pg.execute(
                    text("""
                        SELECT column_name
                        FROM information_schema.columns
                        WHERE table_schema = 'public'
                          AND table_name = :table
                        ORDER BY ordinal_position
                    """),
                    {"table": table},
                )

                pg_columns = [r[0] for r in result.fetchall()]

                # Берём только колонки PostgreSQL, которые можем заполнить
                columns = []

                for column in pg_columns:
                    if column in sqlite_columns:
                        columns.append(column)
                    elif column in DEFAULTS.get(table, {}):
                        columns.append(column)

                if not columns:
                    print("No compatible columns")
                    print()
                    continue

                column_sql = ", ".join(
                    f'"{c}"' for c in columns
                )

                placeholders = ", ".join(
                    f":p{i}" for i in range(len(columns))
                )

                query = text(f"""
                    INSERT INTO "{table}" ({column_sql})
                    VALUES ({placeholders})
                    ON CONFLICT DO NOTHING
                """)

                migrated = 0

                for row in rows:
                    params = {}

                    for i, column in enumerate(columns):

                        if column in sqlite_columns:
                            raw_value = row[column]
                        else:
                            raw_value = DEFAULTS[table][column]

                        params[f"p{i}"] = convert_value(
                            table,
                            column,
                            raw_value
                        )

                    await pg.execute(query, params)
                    migrated += 1

                print(f"PostgreSQL: {migrated} rows processed")
                print()

        print("===================================")
        print("MIGRATION FINISHED")
        print("===================================")

    finally:
        sqlite_db.close()
        await pg_engine.dispose()


if __name__ == "__main__":
    asyncio.run(main())
