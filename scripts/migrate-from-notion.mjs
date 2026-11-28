// 使い方（D1 に migrations/0001_init.sql を適用してから一度だけ実行）
// NOTION_TOKEN=... node scripts/migrate-from-notion.mjs > migrate-data.sql
// wrangler d1 execute notion-wishlist --remote --file=migrate-data.sql
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

const token = process.env.NOTION_TOKEN;
const databaseId = process.env.NOTION_DATABASE_ID ?? "31a1690d811d45f7895dfe9ff0adf29b";
const props = {
  name: process.env.NOTION_PROP_NAME ?? "品名",
  url: process.env.NOTION_PROP_URL ?? "URL",
  price: process.env.NOTION_PROP_PRICE ?? "価格",
  status: process.env.NOTION_PROP_STATUS ?? "ステータス",
  priority: process.env.NOTION_PROP_PRIORITY ?? "優先度",
  purchaseDate: process.env.NOTION_PROP_PURCHASE_DATE ?? "購入予定日",
  memo: process.env.NOTION_PROP_MEMO ?? "メモ",
};

async function notion(path, body) {
  for (let retries = 0; ; retries++) {
    const response = await fetch(`https://api.notion.com/v1${path}`, {
      method: body ? "POST" : "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        "Notion-Version": "2022-06-28",
        "Content-Type": "application/json",
      },
      body: body && JSON.stringify(body),
    });
    if (response.status === 429 && retries < 3) {
      await response.body?.cancel();
      await delay(Number(response.headers.get("Retry-After") ?? 1) * 1000);
      continue;
    }
    if (!response.ok) {
      throw new Error(`Notion API ${path}: ${response.status} ${response.statusText}`);
    }
    return response.json();
  }
}

async function* paginate(readPage) {
  let cursor;
  do {
    const { results, has_more, next_cursor } = await readPage(cursor);
    yield* results;
    if (!has_more) return;
    if (!next_cursor) throw new Error("Notion API did not return the next cursor");
    cursor = next_cursor;
  } while (cursor);
}

function plainText(items) {
  return items.map((item) => item.plain_text ?? "").join("");
}

function pageToItem(page) {
  const read = (key, type) => {
    const prop = page.properties[props[key]];
    return prop?.type === type ? prop[type] ?? null : null;
  };
  return {
    id: page.id,
    name: plainText(read("name", "title") ?? []) || "(無題)",
    url: read("url", "url"),
    price: read("price", "number"),
    status: read("status", "select")?.name ?? null,
    priority: read("priority", "select")?.name ?? null,
    purchase_date: read("purchaseDate", "date")?.start ?? null,
    memo: plainText(read("memo", "rich_text") ?? []) || null,
    created_at: page.created_time,
    updated_at: page.last_edited_time,
  };
}

async function* parseAnalyses(blocks) {
  let current = null;
  for await (const block of blocks) {
    if (block.type === "heading_3" || block.type === "divider") {
      if (current) yield current;
      const match = block.type === "heading_3"
        ? /^🤖 AI 分析（(.+)）$/.exec(plainText(block.heading_3.rich_text))
        : null;
      current = match ? { analyzedAt: match[1], lines: [] } : null;
    } else if (current && block.type === "bulleted_list_item") {
      current.lines.push(`・${plainText(block.bulleted_list_item.rich_text)}`);
    } else if (current && block.type === "paragraph") {
      current.lines.push(plainText(block.paragraph.rich_text));
    }
  }
  if (current) yield current;
}

function sqlValue(value) {
  if (value === null) return "NULL";
  if (typeof value === "number") return String(value);
  return `'${value.replaceAll("'", "''")}'`;
}

function insert(table, row) {
  const columns = Object.keys(row).join(", ");
  const values = Object.values(row).map(sqlValue).join(", ");
  return `INSERT OR REPLACE INTO ${table} (${columns}) VALUES (${values});`;
}

async function main() {
  if (!token) throw new Error("NOTION_TOKEN is not set");

  const statements = [];
  const pages = paginate((cursor) =>
    notion(`/databases/${encodeURIComponent(databaseId)}/query`, {
      page_size: 100,
      start_cursor: cursor,
    })
  );
  for await (const page of pages) {
    if (page.object !== "page" || !("properties" in page) || page.archived) continue;
    const item = pageToItem(page);
    statements.push(insert("items", item));

    const blocks = paginate((cursor) => {
      const query = new URLSearchParams({ page_size: "100" });
      if (cursor) query.set("start_cursor", cursor);
      return notion(`/blocks/${encodeURIComponent(item.id)}/children?${query}`);
    });
    for await (const { lines, analyzedAt } of parseAnalyses(blocks)) {
      statements.push(insert("analyses", {
        id: randomUUID(),
        item_id: item.id,
        analysis: lines.join("\n"),
        analyzed_at: analyzedAt,
      }));
    }
  }
  if (statements.length) process.stdout.write(statements.join("\n") + "\n");
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
