import type { Meal, Plan, ShoppingItem, Unit } from "./types.ts";

const WEEKDAYS = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];
const MEAL_LABEL: Record<Meal, string> = { breakfast: "завтрак", lunch: "обед", dinner: "ужин" };

export const eur = (x: number): string => x.toFixed(2).replace(".", ",") + " €";

export function fmtQty(qty: number, unit: Unit): string {
  const n = (x: number, digits = 1) => String(Number(x.toFixed(digits))).replace(".", ",");
  if (unit === "pcs") return `${n(qty, 0)} шт.`;
  if (unit === "g") return qty >= 1000 ? `${n(qty / 1000, 2)} кг` : `${n(qty, 0)} г`;
  return qty >= 1000 ? `${n(qty / 1000, 2)} л` : `${n(qty, 0)} мл`;
}

function itemLine(it: ShoppingItem): string {
  const label = `${it.name} (${it.ru})`;
  const pack = `${it.packs} × ${fmtQty(it.packSize, it.unit)}`;
  const left = it.leftover > 1e-6 && !it.staple ? `  · останется ${fmtQty(it.leftover, it.unit)}` : "";
  return `  ${label} — ${pack} = ${eur(it.cost)}${left}`;
}

export function renderPlan(plan: Plan, opts: { recipes?: boolean } = {}): string {
  const o = plan.options;
  const out: string[] = [];
  const mealNames = o.meals.map((m) => MEAL_LABEL[m]).join(" + ");
  out.push(`Магазин: ${plan.storeName} · ${o.people} чел. · ${o.days} дн. · ${mealNames}`);
  const filters: string[] = [];
  if (o.diet !== "any") filters.push(`диета: ${o.diet}`);
  if (o.excludeAllergens.length) filters.push(`без: ${o.excludeAllergens.join(", ")}`);
  if (o.maxMinutes) filters.push(`до ${o.maxMinutes} мин`);
  if (filters.length) out.push(`Ограничения: ${filters.join(" · ")}`);
  out.push("");

  out.push("МЕНЮ");
  let lastDay = -1;
  for (const s of plan.slots) {
    const dayLabel = s.day !== lastDay ? WEEKDAYS[s.weekday].padEnd(3) : "   ";
    lastDay = s.day;
    out.push(`${dayLabel} ${MEAL_LABEL[s.meal].padEnd(8)} ${s.recipeName}  (${s.minutes} мин, ~${s.kcalPerPerson} ккал)`);
  }
  out.push("");

  const buy = plan.shopping.filter((i) => !i.staple);
  const staples = plan.shopping.filter((i) => i.staple);
  out.push("СПИСОК ПОКУПОК");
  const byCat = new Map<string, ShoppingItem[]>();
  for (const it of buy) byCat.set(it.category, [...(byCat.get(it.category) ?? []), it]);
  for (const [cat, items] of byCat) {
    out.push(cat);
    for (const it of items) out.push(itemLine(it));
  }
  if (staples.length) {
    out.push("");
    out.push("Базовые запасы (проверьте дома; в сумму входит только использованная доля)");
    for (const it of staples) {
      out.push(`  ${it.name} (${it.ru}) — нужно ${fmtQty(it.needed + it.fromPantry, it.unit)}, упаковка ${fmtQty(it.packSize, it.unit)} = ${eur(it.packPrice)}, доля ${eur(it.cost)}`);
    }
  }
  const pantryUsed = plan.shopping.filter((i) => i.fromPantry > 0);
  if (pantryUsed.length) {
    out.push("");
    out.push("Берём из домашних запасов: " + pantryUsed.map((i) => `${i.ru} ${fmtQty(i.fromPantry, i.unit)}`).join(", "));
  }
  out.push("");

  out.push(`ИТОГО: ${eur(plan.total)}  ·  ${eur(plan.perPersonPerDay)} на человека в день  ·  ~${Math.round(plan.kcalPerPersonPerDay)} ккал в день`);
  out.push(
    plan.realShare > 0.005
      ? `Цены: ≈ ${Math.round(plan.realShare * 100)} % корзины по реальным ценам из каталога магазина, остальное — оценка`
      : `Цены: все оценочные (для этого магазина нет реальных цен)`,
  );
  if (o.budget !== undefined) out.push(`Бюджет: ${eur(o.budget)}`);
  if (plan.savingsVsRandom > 0.005) {
    out.push(
      `Случайное допустимое меню в среднем стоило бы ${eur(plan.randomBaselineCost)}, экономия ≈ ${Math.round(plan.savingsVsRandom * 100)} %`,
    );
  }
  for (const w of plan.warnings) out.push(`⚠ ${w}`);

  if (opts.recipes) {
    out.push("");
    out.push("РЕЦЕПТЫ");
    const seen = new Set<string>();
    for (const s of plan.slots) {
      if (seen.has(s.recipeId)) continue;
      seen.add(s.recipeId);
      out.push(`• ${s.recipeName}: ${s.how}`);
    }
  }
  return out.join("\n");
}
