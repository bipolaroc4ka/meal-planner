import { Catalog, dietRank } from "./catalog.ts";
import { eur } from "./format.ts";
import type {
  DietLevel,
  DietOption,
  Meal,
  Plan,
  PlanOptions,
  PlanSlot,
  Recipe,
  ShoppingItem,
} from "./types.ts";

export const DEFAULT_OPTIONS: PlanOptions = {
  store: "aldi_nord",
  people: 1,
  days: 7,
  startDay: 0,
  meals: ["breakfast", "lunch", "dinner"],
  diet: "any",
  excludeAllergens: [],
  excludeRecipes: [],
  maxRepeat: 2,
  repeatPenalty: 0.6,
  adjacentPenalty: 1.5,
  pantry: {},
  minKcal: 1800,
  kcalPenalty: 1.0,
  seed: 1,
  restarts: 8,
};

const DIET_LIMIT: Record<DietOption, DietLevel> = {
  any: "meat",
  pescetarian: "fish",
  vegetarian: "vegetarian",
  vegan: "vegan",
};

const EPS = 1e-9;
const ANNEAL_STEPS = 400000;

/** Детерминированный ГПСЧ, чтобы один и тот же seed давал один и тот же план. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle<T>(arr: T[], rnd: () => number): T[] {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

interface SlotSpec {
  day: number;
  weekday: number;
  meal: Meal;
  kind: "breakfast" | "main";
}

const MEAL_SHARE: Record<Meal, number> = { breakfast: 0.25, lunch: 0.35, dinner: 0.4 };

interface Cand {
  kcal: number; // ккал на человека за одно блюдо
  recipe: Recipe;
  items: Array<[number, number]>; // [индекс продукта, количество на всю компанию]
}

interface Ctx {
  slots: SlotSpec[];
  cands: Cand[]; // все подходящие рецепты
  slotCands: number[][]; // для каждого слота — индексы в cands
  productIds: string[];
  packSize: Float64Array;
  packPrice: Float64Array;
  staple: Uint8Array;
  pantry: Float64Array;
  maxRepeat: number;
  repeatPenalty: number;
  adjacentPenalty: number;
  kcalTarget: number; // суммарная цель по ккал на человека за весь план
  kcalPenalty: number;
}

function kcalDeficitPenalty(ctx: Ctx, kcal: number): number {
  return (Math.max(0, ctx.kcalTarget - kcal) / 100) * ctx.kcalPenalty;
}

function productCost(ctx: Ctx, pi: number, qty: number): number {
  const need = qty - ctx.pantry[pi];
  if (need <= EPS) return 0;
  if (ctx.staple[pi]) return (need / ctx.packSize[pi]) * ctx.packPrice[pi];
  return Math.ceil(need / ctx.packSize[pi] - EPS) * ctx.packPrice[pi];
}

/** Два слота «рядом»: один и тот же рецепт в них — повод для штрафа (кроме «ужин → обед на следующий день» = остатки). */
function near(a: SlotSpec, b: SlotSpec): boolean {
  const dd = Math.abs(a.day - b.day);
  if (dd === 0) return true;
  if (dd > 1) return false;
  const [first, second] = a.day < b.day ? [a, b] : [b, a];
  return !(first.meal === "dinner" && second.meal === "lunch");
}

class State {
  readonly ctx: Ctx;
  readonly assign: Int32Array;
  readonly totals: Float64Array;
  readonly counts: Int32Array;
  kcal = 0; // суммарные ккал на человека
  cost = 0; // чистая стоимость корзины
  penalty = 0; // штрафы за повторы

  constructor(ctx: Ctx) {
    this.ctx = ctx;
    this.assign = new Int32Array(ctx.slots.length).fill(-1);
    this.totals = new Float64Array(ctx.productIds.length);
    this.counts = new Int32Array(ctx.cands.length);
  }

  get objective(): number {
    return this.cost + this.penalty;
  }

  clone(): State {
    const c = new State(this.ctx);
    c.assign.set(this.assign);
    c.totals.set(this.totals);
    c.counts.set(this.counts);
    c.kcal = this.kcal;
    c.cost = this.cost;
    c.penalty = this.penalty;
    return c;
  }

  private pairPenalty(i: number, r: number): number {
    const { slots, adjacentPenalty } = this.ctx;
    let n = 0;
    for (let j = 0; j < slots.length; j++) {
      if (j !== i && this.assign[j] === r && near(slots[i], slots[j])) n++;
    }
    return n * adjacentPenalty;
  }

  /** Снять назначение со слота i. Возвращает изменение целевой функции. */
  clear(i: number): number {
    const { ctx } = this;
    const a = this.assign[i];
    if (a < 0) return 0;
    let dCost = 0;
    let dPen = -this.pairPenalty(i, a);
    if (this.counts[a] >= 2) dPen -= ctx.repeatPenalty;
    this.counts[a]--;
    const kcalBefore = kcalDeficitPenalty(ctx, this.kcal);
    this.kcal -= ctx.cands[a].kcal;
    dPen += kcalDeficitPenalty(ctx, this.kcal) - kcalBefore;
    for (const [pi, q] of ctx.cands[a].items) {
      const before = productCost(ctx, pi, this.totals[pi]);
      let t = this.totals[pi] - q;
      if (Math.abs(t) < EPS) t = 0;
      this.totals[pi] = t;
      dCost += productCost(ctx, pi, t) - before;
    }
    this.assign[i] = -1;
    this.cost += dCost;
    this.penalty += dPen;
    return dCost + dPen;
  }

  /** Назначить слоту i кандидата r (слот может быть занят — тогда старое назначение снимается).
   *  Возвращает изменение целевой функции или Infinity, если нарушен лимит повторов (состояние не меняется). */
  move(i: number, r: number): number {
    const { ctx } = this;
    if (this.assign[i] === r) return 0;
    if (this.counts[r] >= ctx.maxRepeat) return Infinity;
    let delta = this.clear(i);
    let dCost = 0;
    let dPen = this.pairPenalty(i, r);
    if (this.counts[r] >= 1) dPen += ctx.repeatPenalty;
    this.counts[r]++;
    const kcalBefore = kcalDeficitPenalty(ctx, this.kcal);
    this.kcal += ctx.cands[r].kcal;
    dPen += kcalDeficitPenalty(ctx, this.kcal) - kcalBefore;
    for (const [pi, q] of ctx.cands[r].items) {
      const before = productCost(ctx, pi, this.totals[pi]);
      const t = this.totals[pi] + q;
      this.totals[pi] = t;
      dCost += productCost(ctx, pi, t) - before;
    }
    this.assign[i] = r;
    this.cost += dCost;
    this.penalty += dPen;
    delta += dCost + dPen;
    return delta;
  }
}

function greedyInit(st: State, rnd: () => number): void {
  const { ctx } = st;
  const order = shuffle([...ctx.slots.keys()], rnd);
  for (const i of order) {
    let best = -1;
    let bestScore = Infinity;
    for (const r of ctx.slotCands[i]) {
      const d = st.move(i, r);
      if (d === Infinity) continue;
      const score = d + rnd() * 0.02; // случайный tie-break
      if (score < bestScore) {
        bestScore = score;
        best = r;
      }
      st.clear(i);
    }
    if (best < 0) throw new Error("Не удалось подобрать рецепт: ослабьте ограничения (повторы блюд, время готовки, питание).");
    st.move(i, best);
  }
}

function localSearch(st: State): void {
  const { ctx } = st;
  const n = ctx.slots.length;
  let improved = true;
  while (improved) {
    improved = false;

    // 1) замена блюда в одном слоте
    for (let i = 0; i < n; i++) {
      const cur = st.assign[i];
      let bestR = -1;
      let bestD = -EPS;
      for (const r of ctx.slotCands[i]) {
        if (r === cur) continue;
        const d = st.move(i, r);
        if (d === Infinity) continue;
        if (d < bestD) {
          bestD = d;
          bestR = r;
        }
        st.move(i, cur);
      }
      if (bestR >= 0) {
        st.move(i, bestR);
        improved = true;
      }
    }
    if (improved) continue;

    // 2) одновременная замена в двух слотах (ловит «общие» упаковки: сливки, яйца, сыр...)
    outer: for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const ci = st.assign[i];
        const cj = st.assign[j];
        let bestA = -1;
        let bestB = -1;
        let bestD = -EPS;
        for (const a of ctx.slotCands[i]) {
          const d1 = st.move(i, a);
          if (d1 === Infinity) continue;
          for (const b of ctx.slotCands[j]) {
            if (a === ci && b === cj) continue;
            const d2 = st.move(j, b);
            if (d2 === Infinity) continue;
            if (d1 + d2 < bestD) {
              bestD = d1 + d2;
              bestA = a;
              bestB = b;
            }
            st.move(j, cj);
          }
          st.move(i, ci);
        }
        if (bestA >= 0) {
          st.move(i, bestA);
          st.move(j, bestB);
          improved = true;
          break outer;
        }
      }
    }
  }
}

/** Имитация отжига по одиночным заменам: дёшево по времени и умеет выбираться из локальных минимумов. */
function anneal(st: State, rnd: () => number, steps: number): State {
  const { ctx } = st;
  const n = ctx.slots.length;
  const T0 = 1.5;
  const T1 = 0.02;
  const decay = Math.pow(T1 / T0, 1 / steps);
  let T = T0;
  let best = st.clone();
  for (let k = 0; k < steps; k++, T *= decay) {
    const i = Math.floor(rnd() * n);
    const options = ctx.slotCands[i];
    const r = options[Math.floor(rnd() * options.length)];
    const cur = st.assign[i];
    if (r === cur) continue;
    const d = st.move(i, r);
    if (d === Infinity) continue;
    if (d > 0 && rnd() >= Math.exp(-d / T)) {
      st.move(i, cur); // отклонить ход
    } else if (st.objective < best.objective - EPS) {
      best = st.clone();
    }
  }
  return best;
}

function randomCost(ctx: Ctx, rnd: () => number): number {
  const st = new State(ctx);
  for (const i of shuffle([...ctx.slots.keys()], rnd)) {
    const options = shuffle(ctx.slotCands[i], rnd);
    let placed = false;
    for (const r of options) {
      if (st.move(i, r) !== Infinity) {
        placed = true;
        break;
      }
    }
    if (!placed) throw new Error("Не удалось построить случайное меню для сравнения");
  }
  return st.cost;
}

export function slotsFor(opts: PlanOptions): SlotSpec[] {
  const order: Meal[] = ["breakfast", "lunch", "dinner"];
  const meals = order.filter((m) => opts.meals.includes(m));
  const out: SlotSpec[] = [];
  for (let d = 0; d < opts.days; d++) {
    for (const meal of meals) {
      out.push({ day: d, weekday: (opts.startDay + d) % 7, meal, kind: meal === "breakfast" ? "breakfast" : "main" });
    }
  }
  return out;
}

export function eligibleRecipes(catalog: Catalog, opts: PlanOptions): Recipe[] {
  const maxDiet = dietRank(DIET_LIMIT[opts.diet]);
  const excludedAllergens = new Set(opts.excludeAllergens.map((a) => a.toLowerCase()));
  const excludedRecipes = new Set(opts.excludeRecipes);
  return catalog.recipes.filter((r) => {
    if (excludedRecipes.has(r.id)) return false;
    if (dietRank(catalog.recipeDiet(r)) > maxDiet) return false;
    if (opts.maxMinutes !== undefined && r.minutes > opts.maxMinutes) return false;
    for (const a of catalog.recipeAllergens(r)) if (excludedAllergens.has(a)) return false;
    for (const [pid] of r.ing) {
      const p = catalog.product(pid);
      if (!p.staple && !catalog.isAvailable(opts.store, pid)) return false;
    }
    return true;
  });
}

function validateOptions(o: PlanOptions): void {
  if (!Number.isInteger(o.people) || o.people < 1 || o.people > 12) throw new Error("people: целое число от 1 до 12");
  if (!Number.isInteger(o.days) || o.days < 1 || o.days > 14) throw new Error("days: целое число от 1 до 14");
  if (o.meals.length === 0) throw new Error("meals: выберите хотя бы один приём пищи");
  if (!Number.isInteger(o.maxRepeat) || o.maxRepeat < 1) throw new Error("maxRepeat должен быть ≥ 1");
}

export function planMenu(catalog: Catalog, partial: Partial<PlanOptions> = {}): Plan {
  const opts: PlanOptions = { ...DEFAULT_OPTIONS, ...partial };
  opts.store = opts.store.toLowerCase();
  validateOptions(opts);
  const store = catalog.store(opts.store);
  for (const pid of Object.keys(opts.pantry)) catalog.product(pid);

  const eligible = eligibleRecipes(catalog, opts);
  const slots = slotsFor(opts);

  const productIds = [...catalog.products.keys()];
  const pIndex = new Map(productIds.map((id, i) => [id, i]));
  const cands: Cand[] = eligible.map((recipe) => ({
    kcal: catalog.recipeKcalPerServing(recipe),
    recipe,
    items: recipe.ing.map(([pid, qty]) => [pIndex.get(pid)!, (qty * opts.people) / recipe.servings] as [number, number]),
  }));
  const slotCands = slots.map((s) =>
    cands.flatMap((c, idx) => (c.recipe.meal === s.kind ? [idx] : [])),
  );

  for (const kind of ["breakfast", "main"] as const) {
    const slotCount = slots.filter((s) => s.kind === kind).length;
    if (slotCount === 0) continue;
    const available = cands.filter((c) => c.recipe.meal === kind).length;
    const label = kind === "breakfast" ? "завтраков" : "обедов/ужинов";
    if (available === 0) throw new Error(`Нет подходящих рецептов для ${label}: ослабьте ограничения (питание, аллергены, время, магазин).`);
    if (available * opts.maxRepeat < slotCount) {
      throw new Error(
        `Нужно ${slotCount} ${label}, а подходящих рецептов ${available} при лимите повторов ${opts.maxRepeat}. Разрешите больше повторов блюд или добавьте рецепты.`,
      );
    }
  }

  const ctx: Ctx = {
    slots,
    cands,
    slotCands,
    productIds,
    packSize: Float64Array.from(productIds, (id) => catalog.product(id).packSize),
    packPrice: Float64Array.from(productIds, (id) => catalog.packPrice(opts.store, id)),
    staple: Uint8Array.from(productIds, (id) => (catalog.product(id).staple ? 1 : 0)),
    pantry: Float64Array.from(productIds, (id) => opts.pantry[id] ?? 0),
    maxRepeat: opts.maxRepeat,
    repeatPenalty: opts.repeatPenalty,
    adjacentPenalty: opts.adjacentPenalty,
    kcalTarget: slots.reduce((sum, sl) => sum + MEAL_SHARE[sl.meal] * opts.minKcal, 0),
    kcalPenalty: opts.kcalPenalty,
  };

  const rnd = mulberry32(opts.seed);
  let best: State | undefined;
  for (let k = 0; k < Math.max(1, opts.restarts); k++) {
    const st = new State(ctx);
    greedyInit(st, rnd);
    const annealed = anneal(st, rnd, ANNEAL_STEPS);
    localSearch(annealed);
    if (!best || annealed.objective < best.objective - EPS) best = annealed;
  }
  const chosen = best!;

  // Базовая линия: средняя стоимость случайного допустимого меню
  const TRIALS = 200;
  let sum = 0;
  for (let t = 0; t < TRIALS; t++) sum += randomCost(ctx, rnd);
  const randomBaselineCost = sum / TRIALS;

  return buildPlan(catalog, opts, store.name, ctx, chosen, randomBaselineCost);
}

/** Сколько стоит ровно это же меню (набор рецептов по слотам) в заданном магазине. Для честного сравнения магазинов. */
export function priceBasket(
  catalog: Catalog,
  opts: Partial<PlanOptions>,
  recipeIds: string[],
  storeId: string,
): { total: number; missing: string[] } {
  const o: PlanOptions = { ...DEFAULT_OPTIONS, ...opts };
  const byId = new Map(catalog.recipes.map((r) => [r.id, r]));
  const need = new Map<string, number>();
  for (const id of recipeIds) {
    const r = byId.get(id);
    if (!r) throw new Error(`Неизвестный рецепт: ${id}`);
    for (const [pid, q] of r.ing) need.set(pid, (need.get(pid) ?? 0) + (q * o.people) / r.servings);
  }
  let total = 0;
  const missing: string[] = [];
  for (const [pid, q] of need) {
    const p = catalog.product(pid);
    const left = Math.max(0, q - (o.pantry[pid] ?? 0));
    if (left <= EPS) continue;
    const price = catalog.packPrice(storeId, pid);
    total += p.staple ? (left / p.packSize) * price : Math.ceil(left / p.packSize - EPS) * price;
    if (!p.staple && !catalog.isAvailable(storeId, pid)) missing.push(pid);
  }
  return { total, missing };
}

function buildPlan(
  catalog: Catalog,
  opts: PlanOptions,
  storeName: string,
  ctx: Ctx,
  st: State,
  randomBaselineCost: number,
): Plan {
  // Пересчёт «с нуля», чтобы не тащить накопленную погрешность
  const totals = new Float64Array(ctx.productIds.length);
  const planSlots: PlanSlot[] = [];
  let kcalTotal = 0;
  ctx.slots.forEach((s, i) => {
    const cand = ctx.cands[st.assign[i]];
    for (const [pi, q] of cand.items) totals[pi] += q;
    const kcal = catalog.recipeKcalPerServing(cand.recipe);
    kcalTotal += kcal;
    planSlots.push({
      day: s.day,
      weekday: s.weekday,
      meal: s.meal,
      recipeId: cand.recipe.id,
      recipeName: cand.recipe.name,
      minutes: cand.recipe.minutes,
      kcalPerPerson: Math.round(kcal),
      how: cand.recipe.how,
    });
  });

  const shopping: ShoppingItem[] = [];
  let total = 0;
  let realCost = 0;
  ctx.productIds.forEach((id, pi) => {
    const used = totals[pi];
    if (used <= EPS) return;
    const p = catalog.product(id);
    const fromPantry = Math.min(used, ctx.pantry[pi]);
    const needed = used - fromPantry;
    const staple = !!p.staple;
    const packs = needed <= EPS ? 0 : Math.ceil(needed / p.packSize - EPS);
    const cost = productCost(ctx, pi, used);
    total += cost;
    const priceSource = catalog.priceSource(opts.store, id);
    if (priceSource !== "estimate") realCost += cost;
    shopping.push({
      productId: id,
      name: p.name,
      ru: p.ru,
      category: p.category,
      unit: p.unit,
      staple,
      needed,
      fromPantry,
      packs,
      packSize: p.packSize,
      packPrice: ctx.packPrice[pi],
      priceSource,
      cost,
      leftover: packs * p.packSize - needed,
    });
  });

  const warnings: string[] = [];
  const kcalPerPersonPerDay = kcalTotal / opts.days;
  const kcalTargetPerDay = ctx.kcalTarget / opts.days;
  if (kcalPerPersonPerDay < kcalTargetPerDay * 0.95) {
    warnings.push(
      `Меню даёт в среднем ~${Math.round(kcalPerPersonPerDay)} ккал на человека в день при цели ~${Math.round(kcalTargetPerDay)}. Добавьте приёмы пищи, гарниры или перекусы, либо ослабьте ограничения по питанию.`,
    );
  }
  if (opts.budget !== undefined && total > opts.budget + EPS) {
    warnings.push(
      `Бюджет ${eur(opts.budget)} превышен: меню стоит ${eur(total)}. Попробуйте магазин дешевле, больше повторов блюд или меньше приёмов пищи.`,
    );
  }

  return {
    options: opts,
    storeName,
    slots: planSlots,
    shopping,
    total,
    perPersonPerDay: total / opts.people / opts.days,
    kcalPerPersonPerDay,
    randomBaselineCost,
    savingsVsRandom: randomBaselineCost > 0 ? 1 - total / randomBaselineCost : 0,
    realShare: total > 0 ? realCost / total : 0,
    warnings,
  };
}
