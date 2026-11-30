# unified-farm

Umbrella-репозиторий для двух связанных систем:

- **`apps/hotspot`** — Phone Farm OS: Fastify API, React-интерфейс и device-agent для управления парком Android-устройств (ADB, scrcpy, Policy Gate).
- **`apps/ares`** — CRM-воронка в Telegram: FastAPI, Telethon, SQLAlchemy; диалоги с лидами, атрибуция и аналитика.
- **`db/migrations/hotspot`** — SQL-миграции Head-of-Traffic.
- **`db/migrations/ares`** — место для миграций ares (заполним позже).
- **`docs/ARCHITECTURE.md`** — схема связей между сервисами.

## Быстрый старт

```bash
cp .env.example .env
# заполнить DB_PASSWORD и ключи в .env
make up       # postgres + hotspot-api + hotspot-web + ares
make migrate  # применить SQL-миграции hotspot
```

Порты: `8080` — ares, `8081` — hotspot API, `5173` — hotspot web, `5432` — PostgreSQL.

> Dockerfile'ы для сервисов пока не добавлены: `docker-compose.yml` описывает целевое
> окружение, но `make up` начнёт собирать образы только после их появления.

## Разработка

```bash
cd apps/hotspot
pnpm install
pnpm typecheck
pnpm test
```

История обоих проектов сохранена (git subtree): `git log -- apps/ares`, `git log -- apps/hotspot`.
