import { test } from "node:test";
import assert from "node:assert/strict";
import { Catalog, buildCatalog, dietRank } from "../src/catalog.ts";
import { loadCatalog } from "../src/node-catalog.ts";
import { eligibleRecipes, planMenu, priceBasket, DEFAULT_OPTIONS } from "../src/planner.ts";
import type { Plan } from "../src/types.ts";

const TODAY = "2026-12-11";
const catalog = loadCatalog(undefined, TODAY);
const FAST = { restarts: 2 };

/** Независимый пересчёт стоимости плана: суммируем ингредиенты и считаем упаковки заново. */
function recomputeTotal(plan: Plan, c: Catalog): number {
  const need = new Map<string, number>();
  for (const s of plan.slots) {
    const r = c.recipes.find((x) => x.id === s.recipeId)!;
    for (const [pid, qty] of r.ing) {
      need.set(pid, (need.get(pid) ?? 0) + (qty * plan.options.people) / r.servings);
    }
  }
  let total = 0;
  for (const [pid, qty] of need) {
    const p = c.product(pid);
    const left = Math.max(0, qty - (plan.options.pantry[pid] ?? 0));
    const price = c.packPrice(plan.options.store, pid);
    total += p.staple ? (left / p.packSize) * price : Math.ceil(left / p.packSize - 1e-9) * price;
  }
  return total;
}

test("данные согласованы: все ингредиенты есть в каталоге, 7 магазинов + Aldi Süd как источник реальных цен", () => {
  assert.equal(catalog.stores.size, 8);
  assert.ok(catalog.recipes.length >= 30);
  for (const r of catalog.recipes) {
    for (const [pid] of r.ing) assert.ok(catalog.products.has(pid), `${r.id}: ${pid}`);
  }
});

test("стоимость в плане совпадает с независимым пересчётом", () => {
  for (const store of ["lidl", "rewe"]) {
    const plan = planMenu(catalog, { store, people: 3, days: 5, ...FAST });
    assert.ok(Math.abs(plan.total - recomputeTotal(plan, catalog)) < 0.005, store);
    const itemsSum = plan.shopping.reduce((s, i) => s + i.cost, 0);
    assert.ok(Math.abs(plan.total - itemsSum) < 0.005);
  }
});

test("детерминизм: один seed — один план", () => {
  const a = planMenu(catalog, { seed: 7, ...FAST });
  const b = planMenu(catalog, { seed: 7, ...FAST });
  assert.deepEqual(a.slots.map((s) => s.recipeId), b.slots.map((s) => s.recipeId));
  assert.equal(a.total, b.total);
});

test("количество слотов = дни × приёмы пищи, завтраки только из завтраков", () => {
  const plan = planMenu(catalog, { days: 4, meals: ["breakfast", "dinner"], ...FAST });
  assert.equal(plan.slots.length, 8);
  for (const s of plan.slots) {
    const r = catalog.recipes.find((x) => x.id === s.recipeId)!;
    assert.equal(r.meal, s.meal === "breakfast" ? "breakfast" : "main");
  }
});

test("лимит повторов соблюдается", () => {
  const plan = planMenu(catalog, { maxRepeat: 1, days: 3, ...FAST });
  const ids = plan.slots.map((s) => s.recipeId);
  assert.equal(new Set(ids).size, ids.length);
});

test("веганская диета: ни одного невеганского блюда", () => {
  const plan = planMenu(catalog, { diet: "vegan", maxRepeat: 3, ...FAST });
  for (const s of plan.slots) {
    const r = catalog.recipes.find((x) => x.id === s.recipeId)!;
    assert.equal(dietRank(catalog.recipeDiet(r)), 0, r.id);
  }
});

test("аллергены исключаются", () => {
  const plan = planMenu(catalog, { excludeAllergens: ["gluten", "lactose"], maxRepeat: 3, ...FAST });
  for (const s of plan.slots) {
    const r = catalog.recipes.find((x) => x.id === s.recipeId)!;
    const al = catalog.recipeAllergens(r);
    assert.ok(!al.has("gluten") && !al.has("lactose"), r.id);
  }
});

test("ограничение по времени готовки", () => {
  const plan = planMenu(catalog, { maxMinutes: 20, maxRepeat: 3, ...FAST });
  for (const s of plan.slots) assert.ok(s.minutes <= 20);
});

test("продукт, которого нет в магазине, не попадает в план", () => {
  const custom = loadCatalog(undefined, TODAY);
  custom.prices.unavailable["lidl"] = ["hackfleisch", "haehnchenbrust"];
  const plan = planMenu(custom, { store: "lidl", ...FAST });
  assert.ok(!plan.shopping.some((i) => i.productId === "hackfleisch" || i.productId === "haehnchenbrust"));
  const rest = eligibleRecipes(custom, { ...DEFAULT_OPTIONS, store: "lidl" });
  assert.ok(rest.every((r) => !r.ing.some(([p]) => p === "hackfleisch")));
});

test("домашние запасы уменьшают стоимость и не покупаются", () => {
  const base = planMenu(catalog, { seed: 3, ...FAST });
  const withPantry = planMenu(catalog, { seed: 3, pantry: { reis: 5000, spaghetti: 5000, kartoffeln: 5000 }, ...FAST });
  assert.ok(withPantry.total < base.total);
  for (const id of ["reis", "spaghetti", "kartoffeln"]) {
    const item = withPantry.shopping.find((i) => i.productId === id);
    if (item) assert.equal(item.packs, 0);
  }
});

test("реальная цена (override) учитывается", () => {
  const custom = loadCatalog(undefined, TODAY);
  const before = custom.packPrice("aldi_nord", "reis");
  custom.setPrice("aldi_nord", "reis", 0.99);
  assert.equal(custom.packPrice("aldi_nord", "reis"), 0.99);
  assert.notEqual(before, 0.99);
});

test("оптимизированное меню не дороже случайного и укладывается в калории", () => {
  const plan = planMenu(catalog, { ...DEFAULT_OPTIONS, people: 2, seed: 5 });
  assert.ok(plan.total < plan.randomBaselineCost);
  assert.ok(plan.kcalPerPersonPerDay >= DEFAULT_OPTIONS.minKcal * 0.95, `ккал: ${plan.kcalPerPersonPerDay}`);
});

test("дорогой магазин даёт более дорогой план, чем дискаунтер", () => {
  const cheap = planMenu(catalog, { store: "aldi_nord", seed: 2, ...FAST });
  const pricey = planMenu(catalog, { store: "rewe", seed: 2, ...FAST });
  assert.ok(pricey.total > cheap.total);
});

test("слишком жёсткие ограничения дают понятную ошибку", () => {
  assert.throws(() => planMenu(catalog, { maxRepeat: 1, days: 14, ...FAST }), /max-repeat|повтор/i);
  assert.throws(() => planMenu(catalog, { store: "nope" }), /Неизвестный магазин/);
  assert.throws(() => planMenu(catalog, { people: 0 }), /people/);
});

test("предупреждение о бюджете", () => {
  const plan = planMenu(catalog, { budget: 5, ...FAST });
  assert.ok(plan.warnings.some((w) => w.includes("Бюджет")));
});

test("одна и та же корзина: цена в своём магазине равна итогу плана, в дорогом выше", () => {
  const plan = planMenu(catalog, { store: "lidl", people: 2, seed: 4, ...FAST });
  const ids = plan.slots.map((s) => s.recipeId);
  const own = priceBasket(catalog, plan.options, ids, "lidl");
  assert.ok(Math.abs(own.total - plan.total) < 0.005);
  assert.ok(priceBasket(catalog, plan.options, ids, "rewe").total > own.total);
  assert.ok(priceBasket(catalog, plan.options, ids, "aldi_nord").total <= own.total + 1e-9);
});

test("в сравнении корзины отмечаются продукты, которых нет в магазине", () => {
  const custom = loadCatalog(undefined, TODAY);
  const plan = planMenu(custom, { store: "lidl", seed: 4, ...FAST });
  const used = plan.shopping.find((i) => !i.staple)!.productId;
  custom.prices.unavailable["penny"] = [used];
  const r = priceBasket(custom, plan.options, plan.slots.map((s) => s.recipeId), "penny");
  assert.deepEqual(r.missing, [used]);
});


test("модель магазинов: Aldi Nord и Aldi Süd — разные сети, список как в ТЗ", () => {
  const ids = [...catalog.stores.keys()];
  for (const id of ["aldi_nord", "lidl", "netto", "penny", "kaufland", "rewe", "edeka"]) assert.ok(ids.includes(id), id);
  assert.equal(catalog.store("aldi_nord").name, "Aldi Nord");
  assert.equal(catalog.store("aldi_nord").region, "nord");
  assert.equal(catalog.store("netto").name, "Netto Marken-Discount");
  assert.notEqual(catalog.store("aldi_nord").chain, catalog.store("aldi_sued").chain);
  assert.equal(DEFAULT_OPTIONS.store, "aldi_nord");
  // цены Aldi Süd не переносятся на Aldi Nord: ни одной записи с реальной ценой у Nord
  assert.equal([...catalog.records.values()].filter((r) => r.store === "aldi_nord").length, 0);
  assert.equal(catalog.priceSource("aldi_nord", "spaghetti"), "estimate");
  assert.equal(catalog.priceSource("aldi_sued", "spaghetti"), "real");
});

test("цены: приоритеты, акции с подтверждённым сроком и истёкшие акции", () => {
  assert.equal(catalog.priceSource("aldi_sued", "spaghetti"), "real");
  assert.equal(catalog.packPrice("aldi_sued", "spaghetti"), 0.59);
  assert.equal(catalog.priceSource("lidl", "spaghetti"), "estimate");
  assert.equal(catalog.priceSource("aldi_sued", "kartoffeln"), "estimate");
  // акция недели: действует по 12.12 включительно
  assert.equal(catalog.priceSource("aldi_sued", "apfel"), "promo");
  assert.equal(loadCatalog(undefined, "2026-12-12").priceSource("aldi_sued", "apfel"), "promo");
  // ...потом автоматически перестаёт учитываться (обычной цены в записи нет → оценка)
  const later = loadCatalog(undefined, "2026-12-13");
  assert.equal(later.priceSource("aldi_sued", "apfel"), "estimate");
  assert.equal(later.priceInfo("aldi_sued", "apfel").promoIgnored, "expired");
  assert.equal(later.priceSource("aldi_sued", "spaghetti"), "real");
  // акция без срока не засчитывается (olivenoel): не выдаём её за реальную цену
  assert.equal(catalog.priceSource("aldi_sued", "olivenoel"), "estimate");
  assert.equal(catalog.priceInfo("aldi_sued", "olivenoel").promoIgnored, "no-end-date");
  // ваша правка важнее всего
  const mine = loadCatalog(undefined, TODAY);
  mine.setPrice("aldi_sued", "spaghetti", 0.49);
  assert.equal(mine.priceSource("aldi_sued", "spaghetti"), "user");
  assert.equal(mine.packPrice("aldi_sued", "spaghetti"), 0.49);
});

test("цены: обычная цена + акция, акция ещё не началась, неподтверждённая запись = оценка", () => {
  const base = { productId: "spaghetti", store: "lidl", nameDe: "Spaghetti", packSize: 500, unit: "g" as const, source: "тест", url: "https://example.org", retrievedAt: "2026-12-01", status: "confirmed" as const };
  const mk = (rec: object, today: string) =>
    buildCatalog(catalog.products.size ? [...catalog.products.values()] : [], [...catalog.stores.values()], catalog.recipes, { asOf: "t", overrides: {}, unavailable: {} }, [{ ...base, ...rec }] as never, today);
  const rec = { regularPrice: 0.99, promoPrice: 0.69, promoFrom: "2026-12-10", promoUntil: "2026-12-20" };
  assert.deepEqual([mk(rec, "2026-12-15").priceSource("lidl", "spaghetti"), mk(rec, "2026-12-15").packPrice("lidl", "spaghetti")], ["promo", 0.69]);
  // до начала акции и после её конца — обычная реальная цена
  assert.deepEqual([mk(rec, "2026-12-09").priceSource("lidl", "spaghetti"), mk(rec, "2026-12-09").packPrice("lidl", "spaghetti")], ["real", 0.99]);
  assert.deepEqual([mk(rec, "2026-12-21").priceSource("lidl", "spaghetti"), mk(rec, "2026-12-21").packPrice("lidl", "spaghetti")], ["real", 0.99]);
  // неподтверждённая запись цену даёт, но считается оценкой
  const un = mk({ regularPrice: 0.95, status: "unverified" }, "2026-12-15");
  assert.deepEqual([un.priceSource("lidl", "spaghetti"), un.packPrice("lidl", "spaghetti")], ["estimate", 0.95]);
});

test("данные цен: валидация записей и доля реальных цен в плане", () => {
  const recs = [...catalog.records.values()];
  assert.ok(recs.length >= 35);
  for (const r of recs) {
    assert.equal(r.packSize, catalog.product(r.productId).packSize, r.productId);
    assert.match(r.retrievedAt, /^\d{4}-\d{2}-\d{2}$/);
    assert.match(r.url ?? "", /^https:\/\/www\.aldi-sued\.de\//, r.productId);
    assert.ok(r.nameDe && r.source && r.status);
    assert.ok(r.pricePerUnit && r.pricePerUnit > 0, r.productId);
  }
  // битые данные ловятся
  const bad = { ...recs[0], packSize: 123 };
  assert.throws(() => buildCatalog([...catalog.products.values()], [...catalog.stores.values()], catalog.recipes, { asOf: "t", overrides: {}, unavailable: {} }, [bad] as never, TODAY), /packSize/);
  const sued = planMenu(catalog, { ...DEFAULT_OPTIONS, store: "aldi_sued", people: 2, days: 7, ...FAST });
  assert.ok(sued.realShare > 0.5 && sued.realShare <= 1, `realShare=${sued.realShare}`);
  assert.ok(sued.shopping.some((i) => i.priceSource === "real"));
  const nord = planMenu(catalog, { ...DEFAULT_OPTIONS, people: 2, days: 7, ...FAST });
  assert.equal(nord.options.store, "aldi_nord");
  assert.equal(nord.realShare, 0);
  assert.ok(nord.shopping.every((i) => i.priceSource === "estimate"));
});
