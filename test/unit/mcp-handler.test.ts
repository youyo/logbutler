/**
 * `/mcp` のハンドラ単体の振る舞い(ADR 0021)。Worker 全体を通すと OAuthProvider が先に答えて見えない分
 * (ハンドラ自身の OPTIONS、factory の例外、workers.dev の Host 検証)をここで固定する。
 */

import { afterEach, describe, expect, it, vi } from "vitest";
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

  describe("例外の診断ログ(値は出さない)", () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    const SECRET = "secret-token-in-message";
    const throwing = () =>
      createMcpHandler(
        () => {
          throw new TypeError(SECRET);
        },
        { route: "/mcp" },
      );
    const modernBody = {
      jsonrpc: "2.0",
      id: 9,
      method: "tools/list",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "u", version: "0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    };
    const requests: [string, () => [Request, { parsedBody: unknown }]][] = [
      ["旧版", () => [post("https://logbutler.test/mcp"), { parsedBody: JSON.parse(initialize) }]],
      [
        "2026-07-28",
        () => [
          new Request("https://logbutler.test/mcp?toolsets=issue", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json, text/event-stream",
              "MCP-Protocol-Version": "2026-07-28",
              "Mcp-Method": "tools/list",
            },
            body: JSON.stringify(modernBody),
          }),
          { parsedBody: modernBody },
        ],
      ],
    ];

    for (const [lane, make] of requests) {
      it(`${lane}レーン: factory の例外で mcp_handler_error を 1 行だけ出し、message は出さない(応答は 500 のまま)`, async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        const [request, options] = make();
        const res = await throwing().fetch(request, options);
        expect(res.status).toBe(500);
        expect(error).toHaveBeenCalledTimes(1);
        const [line, ...rest] = error.mock.calls[0] ?? [];
        expect(rest).toEqual([]);
        expect(JSON.parse(String(line))).toEqual({
          event: "mcp_handler_error",
          error_name: "TypeError",
        });
        expect(String(line)).not.toContain(SECRET);
        expect(String(line)).not.toContain("toolsets");
      });
    }

    it("Error でない値が投げられたら error_name は typeof", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const handler = createMcpHandler(
        () => {
          throw SECRET;
        },
        { route: "/mcp" },
      );
      const res = await handler.fetch(post("https://logbutler.test/mcp"), {
        parsedBody: JSON.parse(initialize),
      });
      expect(res.status).toBe(500);
      expect(error).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(error.mock.calls[0]?.[0]))).toEqual({
        event: "mcp_handler_error",
        error_name: "string",
      });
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

  describe("capabilities の見張り(subscriptions/listen の SSE を開いたままにしない。ADR 0002 の追記)", () => {
    // 本番と同じ ALL_TOOLS を登録した McpServer。registerTool が capability を true で上書きしないことも確かめる。
    const production = () =>
      createMcpServer({ getClient: () => fakeClient(), onBacklogUnauthorized: () => {} });

    it("ツールを登録しても tools は { listChanged: false } だけ", () => {
      expect(production().server.getCapabilities().tools).toEqual({ listChanged: false });
    });

    // 将来 resources / prompts(スキルの配信など)を足すと、McpServer は listChanged: true を既定で広告する。
    // すると subscriptions/listen の SSE が閉じず、apiHandler の await response.text() が待ち続ける不具合が再発する。
    // この unit が落ちたら、足した種類で listChanged / subscribe を広告しない設計を先に決めること。
    it("prompts.listChanged・resources.listChanged・resources.subscribe のどれも true を広告しない", () => {
      const caps = production().server.getCapabilities();
      expect(caps.prompts?.listChanged).not.toBe(true);
      expect(caps.resources?.listChanged).not.toBe(true);
      expect(caps.resources?.subscribe).not.toBe(true);
    });

    // スキルの配信(ADR 0023)は resources を使う。skills=true の構成でも listChanged / subscribe を true にしない。
    it("skills=true の構成でも resources.listChanged・resources.subscribe を true にしない", () => {
      const caps = createMcpServer({
        getClient: () => fakeClient(),
        onBacklogUnauthorized: () => {},
        skills: true,
      }).server.getCapabilities();
      expect(caps.resources).toBeDefined();
      expect(caps.resources?.listChanged).not.toBe(true);
      expect(caps.resources?.subscribe).not.toBe(true);
      expect(caps.prompts?.listChanged).not.toBe(true);
      expect(caps.tools).toEqual({ listChanged: false });
    });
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
