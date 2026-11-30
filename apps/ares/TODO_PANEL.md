# ARES Panel — TODO (после сессии 22 сен 2026)

## Сделано 22.09.2026
- Login-модалка вместо prompt() + guard'ы от циклического login()
- Контраст WCAG AA (nav-label, KPI-подписи, muted)
- A11y: aria-label на иконки topbar, role=navigation на сайдбар, aria-current на активный таб
- Человеческие ошибки (Finance, A3, Dashboard) — 3 места
- 18× except: pass → logger.warning/debug
- .env chmod 600, .env.save в _trash/
- 196 main.py.* в _trash/main_py_backups/
- AI Live удалён полностью (-872 строки)
- 9 :root → 1 консолидированный (:root на 16 + --v-* на 3579 не тронут)
- 16 border-radius → 4 токена (31 замена: 8/11/16/999px)

## Осталось

### Пункт 7 — Skeleton вместо "Loading..."
Места:
- 5222 — #activityList (Live Activity)
- 5828 — #experimentsTable
- 5959, 5967 — HTML drawer (#drawerSub, #drawerBody)
- 6651, 6654 — JS openClient() перезатирает те же узлы

Инфраструктура есть: .valeria-loading (строки 2163-2184, shimmer-класс).
Нужно: skeleton-карточки вместо текста, использовать .valeria-loading.

### Пункт 8 — Funnel как progress-bar
Взять паттерн из preview.html (.fn-bar/.fn-fill).

### Пункт 9 — Sparkline на KPI-карточки
Взять паттерн из preview.html (canvas).

### Пункт 10 — Типографическая шкала
17 font-size → 7 токенов.

### Дубли JS (низкий приоритет)
- animateNumber ×2 (7488-7521 и 7616-7641) — НЕ идентичны
- updateRealtimeKpi ×2 (7467-7472 и 7644) — НЕ идентичны
- valeriaControl ×3
Требуют ручного сравнения перед удалением.

### Архитектура (ЭТАП 1 осталось)
- П1.4: CORS wildcard methods/headers
- П1.5: NullPool → pool с pool_pre_ping (только с тестом на проде!)
- П3.7: «VALERIA UI 5.0» (строка 8552+) — вторая UI-система

## Метрики после сессии 22.09.2026
- panel.html: 9459 → 8561 строк (-898)
- JS SYNTAX OK, <div> баланс 374/374
- .env chmod 600
- 196 main.py.* архивированы
