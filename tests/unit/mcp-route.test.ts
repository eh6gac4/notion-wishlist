// @vitest-environment node
import { randomUUID } from "node:crypto";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET, POST } from "@/app/api/mcp/route";
import * as store from "@/lib/store";
import { config } from "@/middleware";

// matcher の評価にセッション認証の初期化は不要。
vi.mock("@/auth", () => ({ auth: vi.fn() }));

const token = "wishlist-test-token";
const endpoint = "https://example.com/api/mcp";
const authorization = { Authorization: `Bearer ${token}` };
const globalRef = globalThis as unknown as { __wishlistMockStore?: unknown };

beforeEach(() => {
  vi.stubEnv("MCP_TOKEN", token);
  vi.stubEnv("USE_MOCK_DATA", "1");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  delete globalRef.__wishlistMockStore;
});

function request(body: unknown, headers: HeadersInit = authorization) {
  return new Request(endpoint, { method: "POST", headers, body: JSON.stringify(body) });
}

async function rpc(method: string, params?: unknown) {
  return (await POST(request({ jsonrpc: "2.0", id: 1, method, params }))).json();
}

async function call(name: string, args?: Record<string, unknown>) {
  const { result } = await rpc("tools/call", { name, arguments: args });
  expect(result.isError).toBe(false);
  return JSON.parse(result.content[0].text);
}

describe("/api/mcp", () => {
  it("MCP_TOKEN が未設定なら 503 を返す", async () => {
    vi.stubEnv("MCP_TOKEN", undefined);
    expect((await POST(request({ jsonrpc: "2.0", id: 1, method: "ping" }))).status).toBe(503);
  });

  it.each([null, "Bearer wrong"])("無効な認証では 401 を返す (%j)", async (value) => {
    const headers = new Headers();
    if (value !== null) headers.set("Authorization", value);
    const response = await POST(request({ jsonrpc: "2.0", id: 1, method: "ping" }, headers));
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toBe("Bearer");
  });

  it("正しいトークンで 5 つのツールを公開する", async () => {
    const { result } = await rpc("tools/list");
    expect(result.tools.map((tool: { name: string }) => tool.name)).toEqual([
      "list_items", "get_item", "create_item", "update_item", "archive_item",
    ]);
    expect(result.tools[2].inputSchema).toMatchObject({
      required: ["name"],
      additionalProperties: false,
      properties: { purchaseDate: { format: "date" } },
    });
  });

  it("同一オリジンを許可し、異なるオリジンでは 403 を返す", async () => {
    const body = { jsonrpc: "2.0", id: 1, method: "ping" };
    expect((await POST(request(body, { ...authorization, Origin: "https://example.com" }))).status).toBe(200);
    expect((await POST(request(body, { ...authorization, Origin: "https://other.example" }))).status).toBe(403);
  });

  it("GET は認可後に 405 を返す", () => {
    expect(GET(new Request(endpoint)).status).toBe(401);
    const response = GET(new Request(endpoint, { headers: authorization }));
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("POST");
  });

  it("initialize と ping に JSON-RPC で応答する", async () => {
    expect(await rpc("initialize")).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "notion-wishlist-mcp", version: "1.0.0" },
      },
    });
    expect(await rpc("ping")).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
  });

  it("通知はツールを実行せず、本文なしの 202 を返す", async () => {
    const name = randomUUID();
    const response = await POST(request({
      jsonrpc: "2.0",
      method: "tools/call",
      params: { name: "create_item", arguments: { name } },
    }));
    expect(response.status).toBe(202);
    expect(await response.text()).toBe("");
    expect(await call("list_items", { query: name })).toEqual([]);
  });

  it("モックで作成・一覧・取得・部分更新・アーカイブができる", async () => {
    const name = `MCP テスト ${randomUUID()}`;
    const created = await call("create_item", {
      name: `  ${name}  `,
      url: "https://example.com/item",
      price: 900,
      priority: "高",
      purchaseDate: "2028-02-29",
      memo: "Budget Review",
    });
    expect(created).toMatchObject({ name, status: "検討中", purchaseDate: "2028-02-29" });
    expect(await call("list_items", { status: "検討中", query: "BUDGET REVIEW", limit: 1 })).toEqual([created]);
    expect(await call("get_item", { id: created.id })).toEqual(created);

    const updated = await call("update_item", { id: created.id, price: 1000, status: "購入済み" });
    expect(updated).toMatchObject({ name, price: 1000, status: "購入済み", memo: "Budget Review" });
    expect(await call("list_items", { query: name.toLowerCase() })).toEqual([updated]);
    expect(await call("list_items", { status: "検討中", query: name })).toEqual([]);

    const cleared = await call("update_item", {
      id: created.id, url: null, price: null, status: null, priority: null, purchaseDate: null, memo: null,
    });
    expect(cleared).toMatchObject({
      name, url: null, price: null, status: null, priority: null, purchaseDate: null, memo: null,
    });
    expect(await call("list_items")).toContainEqual(cleared);
    expect(await call("archive_item", { id: created.id })).toEqual({ ok: true });
    expect(await call("list_items", { query: name })).toEqual([]);
  });

  it("ステータスの明示値と空の URL を受け付ける", async () => {
    const name = randomUUID();
    expect(await call("create_item", { name, status: "保留", url: "" })).toMatchObject({ status: "保留", url: "" });
    expect(await call("create_item", { name, status: null })).toMatchObject({ status: null });
  });

  it.each([
    ["create_item", { name: "商品", unknown: true }, "Unknown argument: unknown"],
    ["create_item", { name: "商品", status: "不正" }, "Invalid status"],
    ["create_item", { name: "商品", purchaseDate: "2026-02-29" }, "purchaseDate must be a valid YYYY-MM-DD date"],
    ["create_item", { name: "  " }, "name must not be empty"],
    ["create_item", { name: "商品", priority: "不正" }, "Invalid priority"],
    ["create_item", { name: "商品", price: "900" }, "Invalid type: price"],
    ["update_item", { id: "mock-1", name: null }, "Invalid type: name"],
    ["list_items", { limit: 0 }, "limit must be a positive integer"],
    ["list_items", { limit: Number.MAX_SAFE_INTEGER + 1 }, "limit must be a positive integer"],
    ["get_item", { id: "missing" }, "Item not found"],
    ["update_item", { id: "missing", name: "商品" }, "Item not found"],
  ])("%s の不正な引数でツールエラーを返す (%j)", async (name, args, message) => {
    const { result } = await rpc("tools/call", { name, arguments: args });
    expect(result).toEqual({ isError: true, content: [{ type: "text", text: message }] });
  });

  it("ストアの内部例外は汎用エラーに変換する", async () => {
    vi.spyOn(store, "listItems").mockRejectedValue(new Error("internal store details"));
    const { result } = await rpc("tools/call", { name: "list_items" });
    expect(result).toEqual({ isError: true, content: [{ type: "text", text: "Item operation failed" }] });
  });

  it("JSON-RPC の不正なリクエストを拒否する", async () => {
    const unparseable = new Request(endpoint, { method: "POST", headers: authorization, body: "{" });
    expect((await (await POST(unparseable)).json()).error.code).toBe(-32700);
    expect((await (await POST(request([]))).json()).error.code).toBe(-32600);
    expect((await rpc("tools/call", [])).error.code).toBe(-32602);
    expect((await rpc("tools/call", {})).error.code).toBe(-32602);
    expect((await rpc("unknown")).error.code).toBe(-32601);
  });

  it("セッション認証の除外は MCP のパスだけに適用する", () => {
    const matches = (url: string) => unstable_doesMiddlewareMatch({ config, nextConfig: {}, url });
    expect(matches("/api/mcp")).toBe(false);
    expect(matches("/api/mcp/")).toBe(false);
    expect(matches("/api/mcp-other")).toBe(true);
    expect(matches("/api/mcp/private")).toBe(true);
    expect(matches("/api/items")).toBe(true);
  });
});
