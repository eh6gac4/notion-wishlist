import { afterEach, describe, expect, it, vi } from "vitest";
import {
  appendAnalysis,
  archiveItem,
  createItem,
  getItem,
  listAnalyses,
  listItems,
  rowToItem,
  updateItem,
} from "@/lib/d1";
import type { D1Database } from "@/lib/d1";
import * as store from "@/lib/store";
import { getCloudflareContext } from "@opennextjs/cloudflare";

vi.mock("@opennextjs/cloudflare", () => ({ getCloudflareContext: vi.fn() }));

type SqlValue = string | number | null;
type Row = Record<string, SqlValue>;

function fakeD1(): D1Database {
  const items = new Map<SqlValue, Row>();
  const analyses: Row[] = [];

  return {
    prepare(sql) {
      let values: SqlValue[] = [];
      return {
        bind(...args) {
          values = args;
          return this;
        },
        async first<T>() {
          expect(sql).toBe("SELECT * FROM items WHERE id = ?");
          return (items.get(values[0]) as T | undefined) ?? null;
        },
        async all<T>() {
          if (sql === "SELECT * FROM items WHERE archived = 0 ORDER BY updated_at DESC") {
            const results = [...items.values()]
              .filter((row) => row.archived === 0)
              .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
            return { results: results as T[] };
          }
          expect(sql).toBe(
            "SELECT analysis, analyzed_at FROM analyses WHERE item_id = ? ORDER BY rowid ASC"
          );
          return { results: analyses.filter((row) => row.item_id === values[0]) as T[] };
        },
        async run() {
          const insert = /^INSERT INTO (items|analyses) \(([^)]+)\)/.exec(sql);
          if (insert) {
            const columns = insert[2].split(", ");
            expect(values).toHaveLength(columns.length);
            const row = Object.fromEntries(columns.map((column, index) => [column, values[index]]));
            if (insert[1] === "items") items.set(row.id, { archived: 0, ...row });
            else analyses.push(row);
            return;
          }
          if (sql === "UPDATE items SET archived = 1 WHERE id = ?") {
            const row = items.get(values[0]);
            if (row) row.archived = 1;
            return;
          }
          const update = /^UPDATE items SET (.+) WHERE id = \?$/.exec(sql);
          if (!update) throw new Error(`予期しない SQL: ${sql}`);
          const columns = update[1].split(", ").map((assignment) => {
            expect(assignment).toMatch(/^\w+ = \?$/);
            return assignment.split(" ")[0];
          });
          expect(values).toHaveLength(columns.length + 1);
          const row = items.get(values[columns.length]);
          if (row) columns.forEach((column, index) => { row[column] = values[index]; });
        },
      };
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe("D1 データ層", () => {
  it("D1 の行を公開形式に変換する", () => {
    const row = {
      id: "item", name: "商品", url: null, price: 0, status: null, priority: null,
      purchase_date: "2026-07-01", memo: null, archived: 0,
      created_at: "2026-06-01T00:00:00.000Z", updated_at: "2026-06-02T00:00:00.000Z",
    };
    expect(rowToItem(row)).toEqual({
      id: "item", name: "商品", url: null, price: 0, status: null, priority: null,
      purchaseDate: row.purchase_date, memo: null,
      createdAt: row.created_at, updatedAt: row.updated_at,
    });
  });

  it("アイテムと分析履歴を保存し、更新順・挿入順で取得する", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T00:00:00.000Z"));
    const db = fakeD1();
    const item = await createItem(db, { name: "商品", price: 0, memo: "備考" });
    expect(item).toMatchObject({
      name: "商品", url: null, price: 0, status: null, priority: null, purchaseDate: null,
      memo: "備考", createdAt: "2026-06-01T00:00:00.000Z", updatedAt: "2026-06-01T00:00:00.000Z",
    });
    expect(await getItem(db, item.id)).toEqual(item);

    vi.setSystemTime(new Date("2026-06-02T00:00:00.000Z"));
    const another = await createItem(db, { name: "別の商品" });
    expect((await listItems(db)).map(({ id }) => id)).toEqual([another.id, item.id]);

    vi.setSystemTime(new Date("2026-06-03T00:00:00.000Z"));
    const updated = await updateItem(db, item.id, {
      price: undefined, memo: null, purchaseDate: "2026-07-01",
    });
    expect(updated).toEqual({
      ...item, memo: null, purchaseDate: "2026-07-01", updatedAt: "2026-06-03T00:00:00.000Z",
    });
    expect((await listItems(db)).map(({ id }) => id)).toEqual([item.id, another.id]);
    await expect(getItem(db, "missing")).rejects.toThrow("item not found: missing");
    await expect(updateItem(db, "missing", {})).rejects.toThrow("item not found: missing");

    await archiveItem(db, item.id);
    expect(await listItems(db)).toEqual([another]);
    expect(await getItem(db, item.id)).toEqual(updated);
    await appendAnalysis(db, item.id, "先に保存", "2026-06-03 12:00");
    await appendAnalysis(db, another.id, "別商品の分析", "2026-06-03 12:30");
    await appendAnalysis(db, item.id, "後に保存", "2026-06-03 11:00");
    expect(await listAnalyses(db, item.id)).toEqual([
      { analysis: "先に保存", analyzedAt: "2026-06-03 12:00" },
      { analysis: "後に保存", analyzedAt: "2026-06-03 11:00" },
    ]);
  });
});

describe("store のバックエンド選択", () => {
  it.each([undefined, "1", "true"])("USE_MOCK_DATA=%s でモックを使う", async (flag) => {
    vi.stubEnv("USE_MOCK_DATA", flag);
    expect(await store.listItems()).not.toHaveLength(0);
    expect(getCloudflareContext).not.toHaveBeenCalled();
  });

  it.each(["0", "false"])("USE_MOCK_DATA=%s で D1 を使う", async (flag) => {
    vi.stubEnv("USE_MOCK_DATA", flag);
    const db = fakeD1();
    vi.mocked(getCloudflareContext).mockReturnValue({
      env: { DB: db } as unknown as ReturnType<typeof getCloudflareContext>["env"],
      cf: undefined,
      ctx: {} as ReturnType<typeof getCloudflareContext>["ctx"],
    });
    const item = await store.createItem({ name: "D1 の商品" });
    expect(await getItem(db, item.id)).toEqual(item);
  });

  it("D1 が明示されている場合はバインディング欠落・コンテキスト取得失敗を報告する", async () => {
    vi.stubEnv("USE_MOCK_DATA", "0");
    vi.mocked(getCloudflareContext).mockReturnValue({
      env: {},
      cf: undefined,
      ctx: {} as ReturnType<typeof getCloudflareContext>["ctx"],
    });
    await expect(store.createItem({ name: "商品" })).rejects.toThrow("binding DB is unavailable");

    const cause = new Error("コンテキスト取得失敗");
    vi.mocked(getCloudflareContext).mockImplementation(() => { throw cause; });
    await expect(store.listItems()).rejects.toMatchObject({ cause });
  });
});
