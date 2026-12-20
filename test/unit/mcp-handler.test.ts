/**
 * `/mcp` のハンドラ単体の振る舞い(ADR 0021)。Worker 全体を通すと OAuthProvider が先に答えて見えない分
 * (ハンドラ自身の OPTIONS、factory の例外、workers.dev の Host 検証)をここで固定する。
 */

import { describe, expect, it } from "vitest";
import { createMcpHandler } from "../../src/mcp/http-handler";
import { createMcpServer } from "../../src/mcp/server";
import { fakeClient } from "../helpers/mcp";

const factory = () =>
  createMcpServer({ tools: [], getClient: () => fakeClient(), onBacklogUnauthorized: () => {} });

const MCP_CORS = {
  "access-control-allow-headers":
    "Content-Type, Accept, Authorization, mcp-session-id, MCP-Protocol-Version, Mcp-Method, Mcp-Name",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "access-control-allow-origin": "*",
  "access-control-expose-headers": "mcp-session-id",
  "access-control-max-age": "86400",
};

function corsOf(res: Response): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of res.headers) if (k.startsWith("access-control-")) out[k] = v;
  return out;
}

const initialize = JSON.stringify({
  jsonrpc: "2.0",
  id: 7,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "u", version: "0" },
  },
});
const post = (url: string, headers: Record<string, string> = {}) =>
  new Request(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...headers,
    },
    body: initialize,
  });

describe("/mcp のハンドラ", () => {
  it("OPTIONS には 200 と固定の CORS ヘッダーで答える", async () => {
    const handler = createMcpHandler(factory, { route: "/mcp" });
    const res = await handler.fetch(
      new Request("https://logbutler.test/mcp", { method: "OPTIONS" }),
    );
    expect(res.status).toBe(200);
    expect(corsOf(res)).toEqual(MCP_CORS);
  });

  it("factory が例外を投げたら 500 の JSON-RPC Internal server error(固定の CORS ヘッダーつき)", async () => {
    const handler = createMcpHandler(
      () => {
        throw new Error("boom");
      },
      { route: "/mcp" },
    );
    const res = await handler.fetch(post("https://logbutler.test/mcp"), {
      parsedBody: JSON.parse(initialize),
    });
    expect(res.status).toBe(500);
    expect(corsOf(res)).toEqual(MCP_CORS);
    expect(await res.json()).toEqual({
      jsonrpc: "2.0",
      error: { code: -32603, message: "Internal server error" },
      id: 7,
    });
  });

  it("2026-07-28 レーンでも factory の例外は 500 の JSON-RPC Internal server error", async () => {
    const handler = createMcpHandler(
      () => {
        throw new Error("boom");
      },
      { route: "/mcp" },
    );
    const body = {
      jsonrpc: "2.0",
      id: 8,
      method: "tools/list",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "u", version: "0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    };
    const res = await handler.fetch(
      new Request("https://logbutler.test/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2026-07-28",
          "Mcp-Method": "tools/list",
        },
        body: JSON.stringify(body),
      }),
      { parsedBody: body },
    );
    expect(res.status).toBe(500);
    expect(corsOf(res)).toEqual(MCP_CORS);
    expect(((await res.json()) as { error: { code: number } }).error.code).toBe(-32603);
  });

  it("workers.dev のホストでは Host ヘッダーを検証する(一致しなければ 403)", async () => {
    const handler = createMcpHandler(factory, { route: "/mcp" });
    const url = "https://logbutler.example.workers.dev/mcp";
    const ok = await handler.fetch(post(url, { Host: "logbutler.example.workers.dev" }));
    expect(ok.status).toBe(200);
    const ng = await handler.fetch(post(url, { Host: "evil.example" }));
    expect(ng.status).toBe(403);
    expect(corsOf(ng)).toEqual(MCP_CORS);
    expect(((await ng.json()) as { error: { message: string } }).error.message).toBe(
      "Invalid Host: evil.example",
    );
  });

  it("workers.dev のホストでは、自ホストの Origin も許す", async () => {
    const handler = createMcpHandler(factory, { route: "/mcp" });
    const url = "https://logbutler.example.workers.dev/mcp";
    const res = await handler.fetch(
      post(url, {
        Host: "logbutler.example.workers.dev",
        Origin: "https://logbutler.example.workers.dev",
      }),
    );
    expect(res.status).toBe(200);
  });
});
