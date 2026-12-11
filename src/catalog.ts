import type { DietLevel, PriceData, PriceRecord, PriceSource, Product, Recipe, Store, Unit } from "./types.ts";

const DIET_RANK: Record<DietLevel, number> = { vegan: 0, vegetarian: 1, fish: 2, meat: 3 };
export const dietRank = (d: DietLevel): number => DIET_RANK[d];

/** Сегодняшняя дата YYYY-MM-DD по локальному времени. */
export function todayIso(d: Date = new Date()): string {
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${m}-${day}`;
}

/** Цена за кг / л (для штучных — за штуку). */
export function pricePerUnit(price: number, packSize: number, unit: Unit): number {
  return Math.round((unit === "pcs" ? price / packSize : (price / packSize) * 1000) * 100) / 100;
}

/** Результат разбора цены: что именно лежит в основе суммы в корзине. */
export interface PriceInfo {
  price: number; // цена упаковки, €
  source: PriceSource;
  record?: PriceRecord; // запись из каталога цен, если она есть (даже если не использована)
  /** Акция из записи уже закончилась / ещё не началась / без срока — и поэтому не учитывается. */
  promoIgnored?: "expired" | "not-started" | "no-end-date";
}

const roundCent = (x: number): number => Math.round(x * 100) / 100;

export class Catalog {
  readonly products: Map<string, Product>;
  readonly stores: Map<string, Store>;
  readonly recipes: Recipe[];
  readonly prices: PriceData;
  readonly records: Map<string, PriceRecord>; // ключ «магазин/продукт»
  readonly today: string;

  constructor(
    products: Product[],
    stores: Store[],
    recipes: Recipe[],
    prices: PriceData,
    records: PriceRecord[] = [],
    today: string = todayIso(),
  ) {
    this.records = new Map(records.map((r) => [`${r.store}/${r.productId}`, r]));
    this.today = today;
    this.products = new Map(products.map((p) => [p.id, p]));
    this.stores = new Map(stores.map((s) => [s.id, s]));
    this.recipes = recipes;
    this.prices = prices;
  }

  product(id: string): Product {
    const p = this.products.get(id);
    if (!p) throw new Error(`Неизвестный продукт: ${id}`);
    return p;
  }

  store(id: string): Store {
    const s = this.stores.get(id.toLowerCase());
    if (!s) {
      throw new Error(`Неизвестный магазин: ${id}. Доступны: ${[...this.stores.keys()].join(", ")}`);
    }
    return s;
  }

  /** Запись каталога цен для пары «магазин + продукт» (без проверки срока). */
  record(storeId: string, productId: string): PriceRecord | undefined {
    return this.records.get(`${storeId}/${productId}`);
  }

  /**
   * Какая цена действует и откуда она.
   * Приоритет: ваша правка → акция (только с подтверждённым сроком) → обычная реальная цена → оценка.
   * Запись со статусом «unverified» даёт цену, но считается оценкой.
   */
  priceInfo(storeId: string, productId: string): PriceInfo {
    const override = this.prices.overrides[storeId]?.[productId];
    const record = this.record(storeId, productId);
    if (override !== undefined) return { price: override, source: "user", record };
    const estimate = (): PriceInfo => ({
      price: roundCent(this.product(productId).price * this.store(storeId).priceFactor),
      source: "estimate",
      record,
    });
    if (!record) return estimate();
    const trusted = record.status !== "unverified";
    let promoIgnored: PriceInfo["promoIgnored"];
    if (record.promoPrice !== undefined) {
      if (!record.promoUntil) promoIgnored = "no-end-date";
      else if (this.today > record.promoUntil) promoIgnored = "expired";
      else if (record.promoFrom && this.today < record.promoFrom) promoIgnored = "not-started";
      else if (trusted) return { price: record.promoPrice, source: "promo", record };
    }
    if (record.regularPrice !== undefined) {
      return { price: record.regularPrice, source: trusted ? "real" : "estimate", record, promoIgnored };
    }
    // акция не действует, а обычной цены в записи нет → оценка
    return { ...estimate(), promoIgnored };
  }

  /** Откуда взята цена: ваша правка → акция → реальная → оценка. */
  priceSource(storeId: string, productId: string): PriceSource {
    return this.priceInfo(storeId, productId).source;
  }

  /** Цена упаковки продукта в магазине, €. */
  packPrice(storeId: string, productId: string): number {
    return this.priceInfo(storeId, productId).price;
  }

  isAvailable(storeId: string, productId: string): boolean {
    return !(this.prices.unavailable[storeId] ?? []).includes(productId);
  }

  recipeDiet(r: Recipe): DietLevel {
    let worst: DietLevel = "vegan";
    for (const [pid] of r.ing) {
      const d = this.product(pid).diet;
      if (DIET_RANK[d] > DIET_RANK[worst]) worst = d;
    }
    return worst;
  }

  recipeAllergens(r: Recipe): Set<string> {
    const out = new Set<string>();
    for (const [pid] of r.ing) for (const a of this.product(pid).allergens) out.add(a);
    return out;
  }

  /** Калории на одну порцию. */
  recipeKcalPerServing(r: Recipe): number {
    let total = 0;
    for (const [pid, qty] of r.ing) {
      const p = this.product(pid);
      total += p.unit === "pcs" ? qty * p.kcal : (qty * p.kcal) / 100;
    }
    return total / r.servings;
  }

  /** Стоимость порции по «цене за единицу» (без округления до упаковок) — для обзора рецептов. */
  recipeUnitCostPerServing(r: Recipe, storeId: string): number {
    let total = 0;
    for (const [pid, qty] of r.ing) {
      const p = this.product(pid);
      total += (qty / p.packSize) * this.packPrice(storeId, pid);
    }
    return total / r.servings;
  }

  setPrice(storeId: string, productId: string, price: number): void {
    this.store(storeId);
    this.product(productId);
    if (!(price > 0)) throw new Error(`Некорректная цена: ${price}`);
    const o = (this.prices.overrides[storeId] ??= {});
    o[productId] = roundCent(price);
  }
}

/** Проверка целостности данных: битые ссылки, нули, дубли. Возвращает список проблем. */
export function validateCatalog(c: Catalog): string[] {
  const errs: string[] = [];
  const seen = new Set<string>();
  for (const r of c.recipes) {
    if (seen.has(r.id)) errs.push(`Дубль рецепта: ${r.id}`);
    seen.add(r.id);
    if (!(r.servings > 0)) errs.push(`${r.id}: servings должно быть > 0`);
    const used = new Set<string>();
    for (const [pid, qty] of r.ing) {
      if (!c.products.has(pid)) errs.push(`${r.id}: неизвестный продукт «${pid}»`);
      if (!(qty > 0)) errs.push(`${r.id}: количество для «${pid}» должно быть > 0`);
      if (used.has(pid)) errs.push(`${r.id}: продукт «${pid}» указан дважды`);
      used.add(pid);
    }
  }
  for (const p of c.products.values()) {
    if (!(p.packSize > 0) || !(p.price > 0)) errs.push(`${p.id}: packSize и price должны быть > 0`);
  }
  for (const [store, byProduct] of Object.entries(c.prices.overrides)) {
    if (!c.stores.has(store)) errs.push(`prices.json: неизвестный магазин «${store}»`);
    for (const pid of Object.keys(byProduct)) {
      if (!c.products.has(pid)) errs.push(`prices.json: неизвестный продукт «${pid}» у ${store}`);
    }
  }
  const seenRec = new Set<string>();
  const isDate = (v: string | undefined) => v === undefined || /^\d{4}-\d{2}-\d{2}$/.test(v);
  for (const r of c.records.values()) {
    const where = `price-records.json: ${r.store}/${r.productId}`;
    if (seenRec.has(`${r.store}/${r.productId}`)) errs.push(`${where}: запись продублирована`);
    seenRec.add(`${r.store}/${r.productId}`);
    if (!c.stores.has(r.store)) errs.push(`${where}: неизвестный магазин`);
    const p = c.products.get(r.productId);
    if (!p) {
      errs.push(`${where}: неизвестный продукт`);
      continue;
    }
    if (r.regularPrice === undefined && r.promoPrice === undefined) errs.push(`${where}: нет ни обычной, ни акционной цены`);
    for (const v of [r.regularPrice, r.promoPrice]) {
      if (v !== undefined && !(v > 0)) errs.push(`${where}: цена должна быть > 0`);
    }
    if (r.packSize !== p.packSize) errs.push(`${where}: packSize ${r.packSize} не совпадает с каталогом (${p.packSize})`);
    if (r.unit !== p.unit) errs.push(`${where}: unit ${r.unit} не совпадает с каталогом (${p.unit})`);
    if (!r.source || !r.nameDe) errs.push(`${where}: нужны source и nameDe`);
    if (r.status !== "unverified" && !r.url) errs.push(`${where}: у подтверждённой цены должна быть ссылка (url)`);
    for (const d of [r.retrievedAt, r.promoFrom, r.promoUntil]) if (!isDate(d)) errs.push(`${where}: дата не в формате YYYY-MM-DD`);
    if (!r.retrievedAt) errs.push(`${where}: нужна дата получения retrievedAt`);
    if (r.promoPrice !== undefined && !r.promoUntil) {
      // допустимо, но такая акция не учитывается — это не ошибка данных
    }
    const shown = r.promoPrice ?? r.regularPrice;
    if (r.pricePerUnit !== undefined && shown !== undefined) {
      const want = pricePerUnit(shown, r.packSize, r.unit);
      if (Math.abs(r.pricePerUnit - want) > 0.02) errs.push(`${where}: pricePerUnit ${r.pricePerUnit} ≠ расчётному ${want}`);
    }
  }
  return errs;
}

/** Собрать каталог из уже прочитанных данных и проверить его целостность. */
export function buildCatalog(
  products: Product[],
  stores: Store[],
  recipes: Recipe[],
  prices: PriceData,
  records: PriceRecord[] = [],
  today: string = todayIso(),
): Catalog {
  const catalog = new Catalog(products, stores, recipes, prices, records, today);
  const errs = validateCatalog(catalog);
  if (errs.length) throw new Error("Ошибки в данных:\n - " + errs.join("\n - "));
  return catalog;
}
