import type { AnalysisResult, WishItem, WishItemInput, WishItemPatch } from "./types";

type SqlValue = string | number | null;

interface D1Statement {
  bind(...values: SqlValue[]): D1Statement;
  first<T>(): Promise<T | null>;
  all<T>(): Promise<{ results: T[] }>;
  run(): Promise<unknown>;
}

// アプリが使う D1 バインディングの操作だけを定義する。
export interface D1Database {
  prepare(sql: string): D1Statement;
}

type ItemRow = Omit<WishItem, "purchaseDate" | "createdAt" | "updatedAt"> & {
  purchase_date: string | null;
  created_at: string;
  updated_at: string;
};

export function rowToItem(row: ItemRow): WishItem {
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    price: row.price,
    status: row.status,
    priority: row.priority,
    purchaseDate: row.purchase_date,
    memo: row.memo,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function listItems(db: D1Database): Promise<WishItem[]> {
  const { results } = await db
    .prepare("SELECT * FROM items WHERE archived = 0 ORDER BY updated_at DESC")
    .all<ItemRow>();
  return results.map(rowToItem);
}

export async function getItem(db: D1Database, id: string): Promise<WishItem> {
  const row = await db.prepare("SELECT * FROM items WHERE id = ?").bind(id).first<ItemRow>();
  if (!row) throw new Error(`item not found: ${id}`);
  return rowToItem(row);
}

export async function createItem(db: D1Database, input: WishItemInput): Promise<WishItem> {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await db.prepare(
    `INSERT INTO items (id, name, url, price, status, priority, purchase_date, memo, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    id,
    input.name,
    input.url ?? null,
    input.price ?? null,
    input.status ?? null,
    input.priority ?? null,
    input.purchaseDate ?? null,
    input.memo ?? null,
    now,
    now
  ).run();
  return getItem(db, id);
}

const PATCH_COLUMNS = {
  name: "name",
  url: "url",
  price: "price",
  status: "status",
  priority: "priority",
  purchaseDate: "purchase_date",
  memo: "memo",
} satisfies Record<keyof WishItemInput, string>;

export async function updateItem(
  db: D1Database,
  id: string,
  patch: WishItemPatch
): Promise<WishItem> {
  const assignments = ["updated_at = ?"];
  const values: SqlValue[] = [new Date().toISOString()];
  for (const key of Object.keys(PATCH_COLUMNS) as (keyof WishItemInput)[]) {
    const value = patch[key];
    if (value === undefined) continue;
    assignments.push(`${PATCH_COLUMNS[key]} = ?`);
    values.push(value);
  }
  await db.prepare(`UPDATE items SET ${assignments.join(", ")} WHERE id = ?`)
    .bind(...values, id)
    .run();
  return getItem(db, id);
}

export async function archiveItem(db: D1Database, id: string): Promise<void> {
  await db.prepare("UPDATE items SET archived = 1 WHERE id = ?").bind(id).run();
}

export async function appendAnalysis(
  db: D1Database,
  itemId: string,
  analysis: string,
  analyzedAt: string
): Promise<void> {
  await db.prepare("INSERT INTO analyses (id, item_id, analysis, analyzed_at) VALUES (?, ?, ?, ?)")
    .bind(crypto.randomUUID(), itemId, analysis, analyzedAt)
    .run();
}

export async function listAnalyses(db: D1Database, itemId: string): Promise<AnalysisResult[]> {
  const { results } = await db
    .prepare("SELECT analysis, analyzed_at FROM analyses WHERE item_id = ? ORDER BY rowid ASC")
    .bind(itemId)
    .all<{ analysis: string; analyzed_at: string }>();
  return results.map(({ analysis, analyzed_at }) => ({ analysis, analyzedAt: analyzed_at }));
}
