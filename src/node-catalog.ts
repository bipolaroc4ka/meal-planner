import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildCatalog, todayIso } from "./catalog.ts";
import type { Catalog } from "./catalog.ts";
import type { PriceData, Product, PriceRecord, Recipe, Store } from "./types.ts";

export const DEFAULT_DATA_DIR = join(import.meta.dirname, "..", "data");

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

export function loadCatalog(dir: string = DEFAULT_DATA_DIR, today: string = todayIso()): Catalog {
  const recordsPath = join(dir, "price-records.json");
  const records = existsSync(recordsPath) ? readJson<PriceRecord[]>(recordsPath) : [];
  return buildCatalog(
    readJson<Product[]>(join(dir, "products.json")),
    readJson<Store[]>(join(dir, "stores.json")),
    readJson<Recipe[]>(join(dir, "recipes.json")),
    readJson<PriceData>(join(dir, "prices.json")),
    records,
    today,
  );
}

export function savePrices(catalog: Catalog, dir: string = DEFAULT_DATA_DIR): void {
  writeFileSync(join(dir, "prices.json"), JSON.stringify(catalog.prices, null, 2) + "\n");
}
