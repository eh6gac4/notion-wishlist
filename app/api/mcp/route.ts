import { createHash, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { archiveItem, createItem, getItem, listItems, updateItem } from "@/lib/store";
import { DEFAULT_STATUS, PRIORITIES, STATUSES, type WishItemInput, type WishItemPatch } from "@/lib/types";

export const dynamic = "force-dynamic";

type FieldSchema = {
  type: string | readonly string[];
  enum?: readonly (string | null)[];
  format?: string;
  minimum?: number;
  minLength?: number;
};

const statusField = { type: "string", enum: STATUSES };
const nullableString = { type: ["string", "null"] };
const requiredString = { type: "string", minLength: 1 };
const itemFields = {
  name: requiredString,
  url: nullableString,
  price: { type: ["number", "null"] },
  status: { ...nullableString, enum: [...STATUSES, null] },
  priority: { ...nullableString, enum: [...PRIORITIES, null] },
  purchaseDate: { ...nullableString, format: "date" },
  memo: nullableString,
};

function schema(properties: Record<string, FieldSchema>, required: string[] = []) {
  return { type: "object", properties, required, additionalProperties: false };
}

const toolDefinitions = [
  {
    name: "list_items",
    description: "ほしいものを一覧表示する。query は品名とメモを部分一致で検索する。",
    inputSchema: schema({
      status: statusField,
      query: { type: "string" },
      limit: { type: "integer", minimum: 1 },
    }),
  },
  {
    name: "get_item",
    description: "ID を指定してほしいものを取得する。",
    inputSchema: schema({ id: requiredString }, ["id"]),
  },
  {
    name: "create_item",
    description: "ほしいものを作成する。ステータスの既定値は「検討中」。",
    inputSchema: schema(itemFields, ["name"]),
  },
  {
    name: "update_item",
    description: "指定したフィールドだけ更新する。品名以外は null でクリアできる。",
    inputSchema: schema({ id: requiredString, ...itemFields }, ["id"]),
  },
  {
    name: "archive_item",
    description: "ID を指定してほしいものをアーカイブする。",
    inputSchema: schema({ id: requiredString }, ["id"]),
  },
];

class ToolError extends Error {}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function authorize(request: Request) {
  const token = process.env.MCP_TOKEN;
  if (!token) return NextResponse.json({ error: "MCP is not configured" }, { status: 503 });

  const supplied = /^Bearer (\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  // ハッシュ化して同じ長さのバイト列を比較する。
  const digest = (value: string) => createHash("sha256").update(value).digest();
  const matches = timingSafeEqual(digest(supplied ?? ""), digest(token));
  if (!supplied || !matches) {
    return NextResponse.json({ error: "Unauthorized" }, {
      status: 401,
      headers: { "WWW-Authenticate": "Bearer" },
    });
  }

  const origin = request.headers.get("origin");
  if (origin !== null && origin !== new URL(request.url).origin) {
    return NextResponse.json({ error: "Forbidden origin" }, { status: 403 });
  }
}

function validateArguments(name: string, args: unknown): Record<string, unknown> {
  const definition = toolDefinitions.find((tool) => tool.name === name);
  if (!definition) throw new ToolError("Unknown tool");
  if (!isObject(args)) throw new ToolError("arguments must be an object");

  const { properties, required } = definition.inputSchema;
  for (const key of required) {
    if (!Object.hasOwn(args, key)) throw new ToolError(`${key} is required`);
  }

  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(properties, key)) throw new ToolError(`Unknown argument: ${key}`);
    const field = properties[key];
    const types = typeof field.type === "string" ? [field.type] : field.type;
    if (value === null && types.includes("null")) continue;

    if (field.type === "integer") {
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < (field.minimum ?? 1)) {
        throw new ToolError(`${key} must be a positive integer`);
      }
    } else if (!types.includes(typeof value) || (typeof value === "number" && !Number.isFinite(value))) {
      throw new ToolError(`Invalid type: ${key}`);
    }

    if (field.enum && !field.enum.some((option) => option === value)) {
      throw new ToolError(`Invalid ${key}`);
    }
    if (typeof value === "string" && field.minLength && !value.trim()) {
      throw new ToolError(`${key} must not be empty`);
    }
    if (typeof value === "string" && field.format === "date") {
      const date = new Date(`${value}T00:00:00.000Z`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(date.getTime()) ||
          date.toISOString().slice(0, 10) !== value) {
        throw new ToolError(`${key} must be a valid YYYY-MM-DD date`);
      }
    }
  }
  return args;
}

async function callTool(name: string, rawArgs: unknown) {
  const args = validateArguments(name, rawArgs);
  if (name === "list_items") {
    const { status, query, limit } = args as {
      status?: string;
      query?: string;
      limit?: number;
    };
    const search = query?.toLowerCase();
    const items = await listItems();
    return items.filter((item) =>
      (status === undefined || item.status === status) &&
      (!search || item.name.toLowerCase().includes(search) || item.memo?.toLowerCase().includes(search))
    ).slice(0, limit);
  }

  if (name === "create_item") {
    const input = args as WishItemInput;
    // Notion とモックはいずれもステータスを補わないため、省略時だけ既定値を設定する。
    return createItem({
      ...input,
      name: input.name.trim(),
      status: input.status === undefined ? DEFAULT_STATUS : input.status,
    });
  }

  const { id, ...patch } = args as WishItemPatch & { id: string };
  const itemId = id.trim();
  if (name === "archive_item") {
    await archiveItem(itemId);
    return { ok: true };
  }

  const existing = await getItem(itemId).catch(() => {
    throw new ToolError("Item not found");
  });
  if (name === "get_item") return existing;
  if (patch.name !== undefined) patch.name = patch.name.trim();
  return updateItem(itemId, patch);
}

function rpcError(id: unknown, code: number, message: string, status = 200) {
  return NextResponse.json({ jsonrpc: "2.0", id, error: { code, message } }, { status });
}

export async function POST(request: Request) {
  const denied = authorize(request);
  if (denied) return denied;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return rpcError(null, -32700, "Parse error", 400);
  }

  if (!isObject(body) || body.jsonrpc !== "2.0" || typeof body.method !== "string" ||
      (Object.hasOwn(body, "id") && typeof body.id !== "string" && !Number.isFinite(body.id))) {
    return rpcError(null, -32600, "Invalid Request", 400);
  }

  // 通知に対してツールを実行せず、本文も返さない。
  if (!Object.hasOwn(body, "id")) return new Response(null, { status: 202 });
  if (body.params !== undefined && !isObject(body.params)) {
    return rpcError(body.id, -32602, "Invalid params");
  }

  let result: unknown;
  switch (body.method) {
    case "initialize":
      result = {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "notion-wishlist-mcp", version: "1.0.0" },
      };
      break;
    case "ping":
      result = {};
      break;
    case "tools/list":
      result = { tools: toolDefinitions };
      break;
    case "tools/call": {
      const params = body.params;
      if (typeof params?.name !== "string") return rpcError(body.id, -32602, "Tool name is required");
      try {
        const value = await callTool(params.name, params.arguments === undefined ? {} : params.arguments);
        result = { content: [{ type: "text", text: JSON.stringify(value) }], isError: false };
      } catch (error) {
        const message = error instanceof ToolError ? error.message : "Item operation failed";
        result = { content: [{ type: "text", text: message }], isError: true };
      }
      break;
    }
    default:
      return rpcError(body.id, -32601, "Method not found");
  }
  return NextResponse.json({ jsonrpc: "2.0", id: body.id, result });
}

export function GET(request: Request) {
  return authorize(request) ?? NextResponse.json({ error: "Method not allowed" }, {
    status: 405,
    headers: { Allow: "POST" },
  });
}
