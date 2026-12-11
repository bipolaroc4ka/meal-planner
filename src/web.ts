// Браузерная точка входа: тот же планировщик, что и в CLI, но с данными внутри бандла.
// Собирается esbuild в web/planner.js. Страница использует его на главном потоке (справочники)
// и в Web Worker (тяжёлые расчёты), чтобы интерфейс не замирал.
import { buildCatalog, pricePerUnit, todayIso } from "./catalog.ts";
import type { Catalog } from "./catalog.ts";
import { DEFAULT_OPTIONS, eligibleRecipes, planMenu, priceBasket } from "./planner.ts";
import productsJson from "../data/products.json" with { type: "json" };
import recipesJson from "../data/recipes.json" with { type: "json" };
import storesJson from "../data/stores.json" with { type: "json" };
import recordsJson from "../data/price-records.json" with { type: "json" };
import type { PlanOptions, PriceRecord, Product, Recipe, Store } from "./types.ts";

const products = productsJson as Product[];
const recipes = recipesJson as Recipe[];
const stores = storesJson as Store[];
const records = recordsJson as PriceRecord[];

export type Overrides = Record<string, Record<string, number>>;
export type Unavailable = Record<string, string[]>;

function catalogWith(overrides: Overrides, unavailable: Unavailable): Catalog {
  return buildCatalog(products, stores, recipes, { asOf: "local", overrides, unavailable }, records, todayIso());
}

/** Справочники для интерфейса. */
export function info() {
  const c = catalogWith({}, {});
  const today = todayIso();
  // Цены из каталога по магазинам: что действует сегодня (promo / real / estimate) и почему.
  // Ваши правки сюда не входят — их хранит страница.
  const prices: Record<string, Record<string, unknown>> = {};
  for (const r of records) {
    const pi = c.priceInfo(r.store, r.productId);
    const shown = pi.price;
    (prices[r.store] ??= {})[r.productId] = {
      ...r,
      source: undefined, // поле записи «откуда получено» отдаём как origin, чтобы не путать с видом цены
      origin: r.source,
      kind: pi.source, // promo | real | estimate
      price: shown,
      perUnit: pricePerUnit(shown, r.packSize, r.unit),
      promoIgnored: pi.promoIgnored ?? null,
    };
  }
  return {
    products,
    stores,
    today,
    prices,
    defaults: DEFAULT_OPTIONS,
    recipes: recipes.map((r) => ({
      id: r.id,
      name: r.name,
      meal: r.meal,
      minutes: r.minutes,
      servings: r.servings,
      ing: r.ing,
      how: r.how,
      kcal: Math.round(c.recipeKcalPerServing(r)),
      diet: c.recipeDiet(r),
      allergens: [...c.recipeAllergens(r)],
    })),
  };
}

export function plan(opts: Partial<PlanOptions>, overrides: Overrides, unavailable: Unavailable) {
  return planMenu(catalogWith(overrides, unavailable), opts);
}

/** Стоимость одного и того же меню во всех магазинах. */
export function compareStores(opts: Partial<PlanOptions>, recipeIds: string[], overrides: Overrides, unavailable: Unavailable) {
  const c = catalogWith(overrides, unavailable);
  return stores.map((s) => ({ id: s.id, name: s.name, ...priceBasket(c, opts, recipeIds, s.id) }));
}

/** Сколько рецептов проходит фильтры — чтобы предупредить о слишком жёстких ограничениях до расчёта. */
export function eligibleCounts(opts: Partial<PlanOptions>, overrides: Overrides, unavailable: Unavailable) {
  const c = catalogWith(overrides, unavailable);
  const list = eligibleRecipes(c, { ...DEFAULT_OPTIONS, ...opts });
  return {
    breakfast: list.filter((r) => r.meal === "breakfast").length,
    main: list.filter((r) => r.meal === "main").length,
  };
}

// Режим Web Worker: принимаем задачи и отвечаем результатом.
const g = globalThis as any;
if (typeof g.document === "undefined" && typeof g.importScripts === "function") {
  g.onmessage = (e: MessageEvent) => {
    const { id, kind, opts, overrides, unavailable } = e.data;
    try {
      const result = kind === "counts" ? eligibleCounts(opts, overrides, unavailable) : plan(opts, overrides, unavailable);
      g.postMessage({ id, ok: true, result });
    } catch (err) {
      g.postMessage({ id, ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  };
}
