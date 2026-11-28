import { getCloudflareContext } from "@opennextjs/cloudflare";
import * as d1 from "./d1";
import type { D1Database } from "./d1";
import { isMockMode } from "./env";
import { formatTimestampJa } from "./format";
import {
  listItemsMock,
  getItemMock,
  createItemMock,
  updateItemMock,
  archiveItemMock,
  analyzeItemMock,
  listAnalysesMock,
} from "./mock";
import type {
  AnalysisResult,
  WishItem,
  WishItemInput,
  WishItemPatch,
} from "./types";

export { isMockMode };

function getDb(): D1Database | null {
  if (isMockMode()) return null;

  let env: { DB?: D1Database };
  try {
    env = getCloudflareContext().env as unknown as { DB?: D1Database };
  } catch (cause) {
    throw new Error("Cloudflare D1 binding DB is unavailable", { cause });
  }
  if (typeof env.DB?.prepare !== "function") {
    throw new Error("Cloudflare D1 binding DB is unavailable");
  }
  return env.DB;
}

export async function listItems(): Promise<WishItem[]> {
  const db = getDb();
  return db ? d1.listItems(db) : listItemsMock();
}

export async function getItem(id: string): Promise<WishItem> {
  const db = getDb();
  return db ? d1.getItem(db, id) : getItemMock(id);
}

export async function createItem(input: WishItemInput): Promise<WishItem> {
  const db = getDb();
  return db ? d1.createItem(db, input) : createItemMock(input);
}

export async function updateItem(
  id: string,
  patch: WishItemPatch
): Promise<WishItem> {
  const db = getDb();
  return db ? d1.updateItem(db, id, patch) : updateItemMock(id, patch);
}

export async function archiveItem(id: string): Promise<void> {
  const db = getDb();
  return db ? d1.archiveItem(db, id) : archiveItemMock(id);
}

export async function analyzeItem(id: string): Promise<AnalysisResult> {
  const db = getDb();
  if (!db) return analyzeItemMock(id);
  const item = await getItem(id);
  // dynamic import で @google/genai を analyze 経路だけに閉じ込め、他 Route の Workers バンドル肥大化を避ける。
  const { analyzeWishItem } = await import("./gemini");
  const analysis = await analyzeWishItem(item);
  const analyzedAt = formatTimestampJa(new Date());
  await d1.appendAnalysis(db, id, analysis, analyzedAt);
  return { analysis, analyzedAt };
}

export async function listAnalyses(id: string): Promise<AnalysisResult[]> {
  const db = getDb();
  return db ? d1.listAnalyses(db, id) : listAnalysesMock(id);
}
