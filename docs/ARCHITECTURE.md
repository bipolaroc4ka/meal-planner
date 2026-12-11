# Архитектура и план миграции

Сейчас: статический сайт на GitHub Pages. Планировщик (`src/planner.ts`) — чистая функция `planMenu(catalog, options) → Plan`,
каталог собирается из JSON (`src/catalog.ts`, `buildCatalog`), одна и та же сборка работает в Node (CLI, тесты) и в браузере (`src/web.ts` → `planner.js`).

## Целевая схема

| Слой | Сейчас | Потом |
|---|---|---|
| Исходный код | GitHub | GitHub |
| Интерфейс | GitHub Pages (`index.html` + `planner.js`) | Cloudflare Pages |
| API | нет (всё в браузере) | Cloudflare Workers: `GET /api/prices?store=`, `GET /api/catalog`, `POST /api/prices/import` |
| База | `data/*.json` внутри сборки | Cloudflare D1 |
| Обновление цен | вручную | Cloudflare Cron Triggers |

Что не придётся переписывать: `planner.ts`, `catalog.ts`, типы и тесты. Меняется только источник данных:
вместо `import ... from "../data/price-records.json"` (`src/web.ts`) и `readFileSync` (`src/node-catalog.ts`) данные приходят из API и передаются в тот же `buildCatalog(products, stores, recipes, prices, records, today)`.

## Таблица цен в D1 (соответствует `PriceRecord`)

```sql
CREATE TABLE price_records (
  store         TEXT NOT NULL,              -- aldi_nord, lidl, ...
  product_id    TEXT NOT NULL,
  name_de       TEXT NOT NULL,
  brand         TEXT,
  pack_size     REAL NOT NULL,
  unit          TEXT NOT NULL CHECK (unit IN ('g','ml','pcs')),
  regular_price REAL,
  promo_price   REAL,
  price_per_unit REAL,                      -- €/кг, €/л или €/шт.
  source        TEXT NOT NULL,
  url           TEXT,
  retrieved_at  TEXT NOT NULL,              -- YYYY-MM-DD
  promo_from    TEXT,
  promo_until   TEXT,
  status        TEXT NOT NULL CHECK (status IN ('confirmed','analog','unverified')),
  note          TEXT,
  PRIMARY KEY (store, product_id),
  CHECK (regular_price IS NOT NULL OR promo_price IS NOT NULL)
);
```

Правила, которые должен соблюдать и сервер: акция без `promo_until` не учитывается; истёкшая акция выпадает автоматически (сравнение с датой на момент расчёта);
запись без источника и ссылки сохраняется только как `unverified` и считается оценкой.

## Cron-обновление цен

Cron Trigger запускает Worker, который берёт цены **только из разрешённых источников** (официальный API/фид магазина или ручной импорт CSV)
и пишет в `price_records` с `retrieved_at = сегодня`. Скрапинг страниц без разрешения не предполагается. Пока источника нет — цены вносятся вручную (`import-prices` / вкладка «Цены»).

## Режимы A и B (магазины)

* **A — один магазин** (есть): меню и корзина оптимизируются под цены и ассортимент одного магазина (`planMenu`, `unavailable` по магазину).
* **B — несколько магазинов** (не реализован): план — для каждого продукта выбрать магазин с лучшей ценой упаковки, затем
  штрафовать каждую дополнительную поездку (`tripPenalty` в целевой функции) и не рекомендовать поездку ради экономии меньше порога.
  `priceBasket()` уже считает фиксированную корзину по ценам любого магазина, это основа для сравнения вариантов.
