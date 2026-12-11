import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { loadCatalog, savePrices } from "./node-catalog.ts";
import { eur, renderPlan } from "./format.ts";
import { eligibleRecipes, planMenu, DEFAULT_OPTIONS } from "./planner.ts";
import type { DietOption, Meal, PlanOptions } from "./types.ts";

const HELP = `Планировщик рациона с минимальной стоимостью корзины (Германия)

Команды:
  plan            собрать меню и список покупок
  compare         сравнить стоимость того же запроса во всех магазинах
  recipes         список рецептов со стоимостью порции в магазине
  set-price       записать реальную цену упаковки: --store aldi_nord --product reis --price 1.79
  import-prices   загрузить цены из CSV (store,product_id,price): import-prices файл.csv

Параметры plan / compare:
  --store aldi_nord       aldi_nord | lidl | netto | penny | kaufland | rewe | edeka | aldi_sued
  --people 2              на сколько человек готовить
  --days 7                сколько дней
  --start mo              с какого дня недели (mo di mi do fr sa so)
  --meals breakfast,lunch,dinner
  --diet any              any | pescetarian | vegetarian | vegan
  --exclude gluten,lactose    аллергены/непереносимость (gluten lactose egg fish peanut soy)
  --skip recipe_id,...    исключить рецепты
  --max-min 40            максимум минут на рецепт
  --max-repeat 2          сколько раз рецепт может повторяться
  --pantry reis:500,eier:6    что уже есть дома (product_id:кол-во в г/мл/шт.)
  --budget 40             бюджет в €, при превышении будет предупреждение
  --min-kcal 1800         целевой минимум ккал на человека в день (мягкое ограничение)
  --seed 1                для воспроизводимости; --restarts 8 — число независимых попыток оптимизации
  --recipes               добавить краткие рецепты в вывод
  --json                  вывод в JSON
`;

const DAY_CODES = ["mo", "di", "mi", "do", "fr", "sa", "so"];

function list(v: string | undefined): string[] {
  return v ? v.split(",").map((s) => s.trim()).filter(Boolean) : [];
}

function num(v: string | undefined, name: string): number | undefined {
  if (v === undefined) return undefined;
  const x = Number(v.replace(",", "."));
  if (!Number.isFinite(x)) throw new Error(`--${name}: ожидается число, получено «${v}»`);
  return x;
}

function parsePantry(v: string | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const part of list(v)) {
    const [id, qty] = part.split(":");
    const n = Number(qty);
    if (!id || !Number.isFinite(n) || n <= 0) throw new Error(`--pantry: неверный элемент «${part}», нужен формат id:кол-во`);
    out[id] = n;
  }
  return out;
}

const OPTION_SPEC = {
  store: { type: "string" },
  people: { type: "string" },
  days: { type: "string" },
  start: { type: "string" },
  meals: { type: "string" },
  diet: { type: "string" },
  exclude: { type: "string" },
  skip: { type: "string" },
  "max-min": { type: "string" },
  "max-repeat": { type: "string" },
  pantry: { type: "string" },
  budget: { type: "string" },
  "min-kcal": { type: "string" },
  seed: { type: "string" },
  restarts: { type: "string" },
  recipes: { type: "boolean" },
  json: { type: "boolean" },
  product: { type: "string" },
  price: { type: "string" },
} as const;

type Values = ReturnType<typeof parseArgs<{ options: typeof OPTION_SPEC; allowPositionals: true }>>["values"];

function toPlanOptions(v: Values): Partial<PlanOptions> {
  const o: Partial<PlanOptions> = {};
  if (v.store) o.store = v.store;
  const people = num(v.people, "people");
  if (people !== undefined) o.people = people;
  const days = num(v.days, "days");
  if (days !== undefined) o.days = days;
  if (v.start) {
    const i = DAY_CODES.indexOf(v.start.toLowerCase().slice(0, 2));
    if (i < 0) throw new Error(`--start: ожидается один из ${DAY_CODES.join(" ")}`);
    o.startDay = i;
  }
  if (v.meals) {
    const meals = list(v.meals) as Meal[];
    for (const m of meals) if (!["breakfast", "lunch", "dinner"].includes(m)) throw new Error(`--meals: неизвестный приём пищи «${m}»`);
    o.meals = meals;
  }
  if (v.diet) {
    if (!["any", "pescetarian", "vegetarian", "vegan"].includes(v.diet)) throw new Error(`--diet: неизвестное значение «${v.diet}»`);
    o.diet = v.diet as DietOption;
  }
  if (v.exclude) o.excludeAllergens = list(v.exclude);
  if (v.skip) o.excludeRecipes = list(v.skip);
  const maxMin = num(v["max-min"], "max-min");
  if (maxMin !== undefined) o.maxMinutes = maxMin;
  const maxRepeat = num(v["max-repeat"], "max-repeat");
  if (maxRepeat !== undefined) o.maxRepeat = maxRepeat;
  if (v.pantry) o.pantry = parsePantry(v.pantry);
  const budget = num(v.budget, "budget");
  if (budget !== undefined) o.budget = budget;
  const minKcal = num(v["min-kcal"], "min-kcal");
  if (minKcal !== undefined) o.minKcal = minKcal;
  const seed = num(v.seed, "seed");
  if (seed !== undefined) o.seed = seed;
  const restarts = num(v.restarts, "restarts");
  if (restarts !== undefined) o.restarts = restarts;
  return o;
}

function main(argv: string[]): void {
  const { values, positionals } = parseArgs({ args: argv, options: OPTION_SPEC, allowPositionals: true });
  const [cmd = "help", ...rest] = positionals;
  if (cmd === "help" || cmd === "--help") {
    console.log(HELP);
    return;
  }
  const catalog = loadCatalog();

  if (cmd === "plan") {
    const plan = planMenu(catalog, toPlanOptions(values));
    console.log(values.json ? JSON.stringify(plan, null, 2) : renderPlan(plan, { recipes: values.recipes }));
    return;
  }

  if (cmd === "compare") {
    const base = toPlanOptions(values);
    const rows = [...catalog.stores.values()].map((s) => {
      const plan = planMenu(catalog, { ...base, store: s.id });
      return { store: s.name, total: plan.total, perPersonPerDay: plan.perPersonPerDay };
    });
    rows.sort((a, b) => a.total - b.total);
    if (values.json) {
      console.log(JSON.stringify(rows, null, 2));
      return;
    }
    const cheapest = rows[0].total;
    console.log("Магазин      Итого        На чел./день   К самому дешёвому");
    for (const r of rows) {
      const diff = r.total - cheapest;
      console.log(
        `${r.store.padEnd(12)} ${eur(r.total).padStart(10)}   ${eur(r.perPersonPerDay).padStart(10)}     ${diff < 0.005 ? "—" : "+" + eur(diff)}`,
      );
    }
    const withReal = [...new Set([...catalog.records.values()].map((r) => r.store))];
    const names = withReal.map((id) => catalog.store(id).name).join(", ");
    console.log(`\nРеальные цены (на ${catalog.today}) есть только у: ${names || "—"}. У остальных магазинов цена — оценка: базовая цена × коэффициент из data/stores.json.`);
    console.log("Разница между такими магазинами отражает коэффициенты, а не реальные ценники. Внесите реальные цены: set-price / import-prices или data/price-records.json.");
    return;
  }

  if (cmd === "recipes") {
    const opts = { ...DEFAULT_OPTIONS, ...toPlanOptions(values) };
    const store = catalog.store(opts.store);
    const rows = eligibleRecipes(catalog, opts)
      .map((r) => ({
        r,
        cost: catalog.recipeUnitCostPerServing(r, store.id),
        kcal: catalog.recipeKcalPerServing(r),
      }))
      .sort((a, b) => a.cost - b.cost);
    console.log(`Рецепты (${store.name}), стоимость порции по цене за единицу:`);
    for (const { r, cost, kcal } of rows) {
      console.log(
        `${eur(cost).padStart(8)}  ${String(Math.round(kcal)).padStart(4)} ккал  ${String(r.minutes).padStart(3)} мин  ${r.meal === "breakfast" ? "завтрак" : "основное"}  ${r.name}  [${r.id}]`,
      );
    }
    return;
  }

  if (cmd === "set-price") {
    if (!values.store || !values.product || values.price === undefined) throw new Error("Нужны --store, --product и --price");
    const price = num(values.price, "price")!;
    catalog.setPrice(values.store.toLowerCase(), values.product, price);
    savePrices(catalog);
    console.log(`Записано: ${values.store} / ${values.product} = ${eur(price)}`);
    return;
  }

  if (cmd === "import-prices") {
    const file = rest[0];
    if (!file) throw new Error("Укажите CSV-файл: import-prices файл.csv (колонки: store,product_id,price)");
    const lines = readFileSync(file, "utf8").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    let n = 0;
    for (const [idx, line] of lines.entries()) {
      const cols = line.split(line.includes(";") ? ";" : ",").map((c) => c.trim());
      if (idx === 0 && Number.isNaN(Number(cols[2]?.replace(",", ".")))) continue; // заголовок
      const [store, product, priceRaw] = cols;
      catalog.setPrice(store.toLowerCase(), product, Number(priceRaw.replace(",", ".")));
      n++;
    }
    savePrices(catalog);
    console.log(`Импортировано цен: ${n}`);
    return;
  }

  throw new Error(`Неизвестная команда «${cmd}». Запустите: node src/cli.ts help`);
}

try {
  main(process.argv.slice(2));
} catch (e) {
  console.error("Ошибка: " + (e instanceof Error ? e.message : String(e)));
  process.exit(1);
}
