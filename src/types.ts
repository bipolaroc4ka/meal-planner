export type Unit = "g" | "ml" | "pcs";
export type DietLevel = "vegan" | "vegetarian" | "fish" | "meat";
export type RecipeMeal = "breakfast" | "main";
export type Meal = "breakfast" | "lunch" | "dinner";

export interface Product {
  id: string;
  name: string; // немецкое название (как на ценнике)
  ru: string;
  category: string; // отдел магазина
  unit: Unit;
  packSize: number; // размер упаковки в unit
  price: number; // базовая цена упаковки, € (уровень дискаунтера)
  kcal: number; // на 100 g/ml, либо на 1 шт. для pcs
  diet: DietLevel;
  allergens: string[];
  staple?: boolean; // запасы «на много недель»: масло, специи, мука...
}

export interface Store {
  id: string;
  name: string;
  chain: string; // торговая сеть: Aldi Nord и Aldi Süd — разные сети
  region: "nord" | "sued" | "national";
  kind: "discounter" | "supermarket";
  priceFactor: number; // оценка цены = базовая цена продукта × коэффициент
  note?: string;
}

export interface Recipe {
  id: string;
  name: string;
  meal: RecipeMeal;
  servings: number; // на сколько порций заданы количества
  minutes: number;
  ing: Array<[productId: string, qty: number]>;
  how: string;
}

/** Откуда взята цена, которой считается корзина (от самой надёжной к самой слабой). */
export type PriceSource = "user" | "promo" | "real" | "estimate";

/**
 * Запись о цене товара в конкретном магазине (поставляется как data/price-records.json,
 * в будущем — строка таблицы в D1). Одна запись на пару «магазин + продукт».
 */
export interface PriceRecord {
  productId: string; // продукт каталога
  store: string; // id магазина
  nameDe: string; // название товара на ценнике
  brand?: string;
  packSize: number; // размер упаковки на полке, в единицах продукта (g / ml / pcs)
  unit: Unit;
  regularPrice?: number; // обычная цена упаковки, €
  promoPrice?: number; // акционная цена упаковки, €; без promoUntil не учитывается
  pricePerUnit?: number; // €/кг или €/л (для pcs — €/шт.) на момент получения
  source: string; // откуда: сайт/каталог/«вручную»
  url?: string; // страница товара или раздела каталога
  retrievedAt: string; // YYYY-MM-DD, когда цена получена
  promoFrom?: string; // YYYY-MM-DD, начало акции (если известно)
  promoUntil?: string; // YYYY-MM-DD, акция действует по эту дату включительно
  /** confirmed — цена именно этого товара подтверждена источником; analog — подтверждена цена ближайшего аналога; unverified — не подтверждена (считается оценкой). */
  status: "confirmed" | "analog" | "unverified";
  note?: string;
}

export interface PriceData {
  asOf: string;
  note?: string;
  /** store -> product -> цена упаковки в €, перекрывает базовую цену × priceFactor */
  overrides: Record<string, Record<string, number>>;
  /** store -> список product id, которых в магазине нет */
  unavailable: Record<string, string[]>;
}

export type DietOption = "any" | "pescetarian" | "vegetarian" | "vegan";

export interface PlanOptions {
  store: string;
  people: number;
  days: number;
  startDay: number; // 0 = Пн
  meals: Meal[];
  diet: DietOption;
  excludeAllergens: string[];
  excludeRecipes: string[];
  maxMinutes?: number;
  maxRepeat: number; // сколько раз один рецепт может встретиться в плане
  repeatPenalty: number; // «штраф» в € за каждое повторение (разнообразие)
  adjacentPenalty: number; // доп. штраф за одно и то же блюдо два дня подряд
  pantry: Record<string, number>; // что уже есть дома: product id -> кол-во в unit
  budget?: number;
  minKcal: number; // целевой минимум ккал на человека в день
  kcalPenalty: number; // «штраф» в € за каждые 100 ккал недобора
  seed: number;
  restarts: number;
}

export interface PlanSlot {
  day: number; // 0-based индекс дня в плане
  weekday: number; // 0 = Пн
  meal: Meal;
  recipeId: string;
  recipeName: string;
  minutes: number;
  kcalPerPerson: number;
  how: string;
}

export interface ShoppingItem {
  productId: string;
  name: string;
  ru: string;
  category: string;
  unit: Unit;
  staple: boolean;
  needed: number; // сколько нужно докупить (за вычетом запасов дома)
  fromPantry: number;
  packs: number;
  packSize: number;
  packPrice: number;
  priceSource: PriceSource;
  cost: number; // для staple — пропорциональная доля, иначе packs × packPrice
  leftover: number; // что останется после готовки
}

export interface Plan {
  options: PlanOptions;
  storeName: string;
  slots: PlanSlot[];
  shopping: ShoppingItem[];
  total: number;
  perPersonPerDay: number;
  kcalPerPersonPerDay: number;
  randomBaselineCost: number;
  savingsVsRandom: number; // 0..1
  realShare: number; // доля стоимости корзины, посчитанная по реальным (или вашим) ценам, 0..1
  warnings: string[];
}
