/**
 * `/mcp` の HTTP 面(メソッド・パス・Origin・CORS ヘッダー)を Worker 全体への HTTP で固定する(ADR 0021)。
 *
 * ハンドラを agents の `createMcpHandler` から @modelcontextprotocol/server 自身の `createMcpHandler` へ移したときに、
 * 移行前と同じ応答になることを確かめるためのテスト。移行前(main)の実測値をそのまま期待値にしている。
 * 例外は SDK 2.6.0 への更新(ADR 0022 の 2026-12-21 の追記)で文書化された変更だけ: 405 に `Allow: POST` が付く
 * (server 2.4.0 の CHANGELOG、PR #3002)。
 *
 * - OPTIONS と未認証の要求は OAuthProvider が apiHandler より前に答える(ハンドラの差は出ない)。
 * - 認証済みの要求は apiHandler に届く。ハンドラの応答には固定の CORS ヘッダー(`MCP_CORS`)が付き、
 *   Origin があるときは OAuthProvider が足りないものだけを足す(`Vary: Origin` と Expose の追記)。
 * - Origin は localhost 系だけを許し、それ以外(自オリジンを含む)は 403。
 * - ハンドラの外で作る応答(toolsets の 400、Backlog 401 の変換)には固定の CORS ヘッダーが付かない。
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { jsonResponse, mockOutboundFetch } from "../helpers/mock-fetch";
import {
  BACKLOG_HOST,
  MCP_URL,
  MODERN_VERSION,
  ORIGIN,
  runAuthorizationFlow,
  setupMocks,
  type TokenSet,
  worker,
} from "../helpers/oauth-flow";

/** ハンドラの応答に付く固定の CORS ヘッダー(agents の既定と同じ値)。 */
const MCP_CORS = {
  "access-control-allow-headers":
    "Content-Type, Accept, Authorization, mcp-session-id, MCP-Protocol-Version, Mcp-Method, Mcp-Name",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "access-control-allow-origin": "*",
  "access-control-expose-headers": "mcp-session-id",
  "access-control-max-age": "86400",
};
/** Origin つきの要求では、OAuthProvider が Expose に WWW-Authenticate / Retry-After を足し、Vary: Origin を付ける。 */
const MCP_CORS_WITH_ORIGIN = {
  ...MCP_CORS,
  "access-control-expose-headers": "mcp-session-id, WWW-Authenticate, Retry-After",
  vary: "Origin",
};
/** OAuthProvider だけが付ける CORS ヘッダー(Origin を反射する)。 */
const oauthCors = (origin: string) => ({
  "access-control-allow-headers": "Authorization, *",
  "access-control-allow-methods": "*",
  "access-control-allow-origin": origin,
  "access-control-expose-headers": "WWW-Authenticate, Retry-After",
  "access-control-max-age": "86400",
  vary: "Origin",
});

const FOREIGN = "https://client.example";
const LOCALHOST = "http://localhost:6274";
const JSON_HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
};
const MODERN_HEADERS = { "MCP-Protocol-Version": MODERN_VERSION, "Mcp-Method": "tools/list" };

const legacyInitialize = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "surface", version: "0" },
  },
});
const legacyUserMe = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name: "logbutler_user_me", arguments: {} },
});
const modernToolsList = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/list",
  params: {
    _meta: {
      "io.modelcontextprotocol/protocolVersion": MODERN_VERSION,
      "io.modelcontextprotocol/clientInfo": { name: "surface", version: "0" },
      "io.modelcontextprotocol/clientCapabilities": {},
    },
  },
});

/** CORS 系・Allow・Vary のヘッダーだけを小文字のキーで取り出す。 */
function corsOf(res: Response): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of res.headers) {
    if (k.startsWith("access-control-") || k === "vary" || k === "allow") out[k] = v;
  }
  return out;
}

const METHOD_NOT_ALLOWED = {
  jsonrpc: "2.0",
  error: { code: -32000, message: "Method not allowed." },
  id: null,
};
const invalidOrigin = (host: string) => ({
  jsonrpc: "2.0",
  error: { code: -32000, message: `Invalid Origin: ${host}` },
  id: null,
});

let token = "";
const auth = () => ({ Authorization: `Bearer ${token}` });

beforeAll(async () => {
  await setupMocks();
  const flow = await runAuthorizationFlow();
  token = ((await flow.tokenResponse.json()) as TokenSet).access_token;
  vi.restoreAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("OPTIONS と未認証は OAuthProvider が答える(ハンドラに届かない)", () => {
  it("OPTIONS(Origin なし)は 204、CORS ヘッダーなし", async () => {
    const res = await worker.fetch(MCP_URL, { method: "OPTIONS" });
    expect(res.status).toBe(204);
    expect(corsOf(res)).toEqual({});
  });

  it("OPTIONS(Origin あり)は 204 で Origin を反射する。認証の有無で変わらない", async () => {
    const preflights: Record<string, string>[] = [
      { Origin: FOREIGN, "Access-Control-Request-Method": "POST" },
      { Origin: FOREIGN, ...auth() },
    ];
    for (const headers of preflights) {
      const res = await worker.fetch(MCP_URL, { method: "OPTIONS", headers });
      expect(res.status).toBe(204);
      expect(corsOf(res)).toEqual(oauthCors(FOREIGN));
    }
  });

  it("未認証の GET / POST は 401 + WWW-Authenticate", async () => {
    for (const init of [
      { method: "GET", headers: { Accept: "text/event-stream" } },
      { method: "POST", headers: JSON_HEADERS, body: legacyInitialize },
    ]) {
      const res = await worker.fetch(MCP_URL, init);
      expect(res.status).toBe(401);
      expect(res.headers.get("WWW-Authenticate")).toContain('Bearer realm="OAuth"');
      expect(res.headers.get("WWW-Authenticate")).toContain(
        `resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
      );
    }
  });
});

describe("認証済みの GET / DELETE / PUT は 405(ステートレス。セッション操作はない)", () => {
  for (const method of ["GET", "DELETE", "PUT"]) {
    it(`${method} は 405 Method not allowed と固定の CORS ヘッダーと Allow: POST`, async () => {
      const res = await worker.fetch(MCP_URL, {
        method,
        headers: {
          ...auth(),
          ...(method === "GET" ? { Accept: "text/event-stream" } : JSON_HEADERS),
        },
        ...(method === "PUT" ? { body: "{}" } : {}),
      });
      expect(res.status).toBe(405);
      expect(res.headers.get("Content-Type")).toBe("application/json");
      // SDK 2.4.0 から、非 POST への 405 に `Allow: POST` が付く(CHANGELOG、PR #3002。ADR 0022 の 2026-12-21 の追記)。
      expect(corsOf(res)).toEqual({ ...MCP_CORS, allow: "POST" });
      expect(await res.json()).toEqual(METHOD_NOT_ALLOWED);
    });
  }
});

describe("認証済みの POST", () => {
  it("旧版の initialize は 200(SSE)と固定の CORS ヘッダー", async () => {
    const res = await worker.fetch(MCP_URL, {
      method: "POST",
      headers: { ...auth(), ...JSON_HEADERS },
      body: legacyInitialize,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/event-stream");
    expect(corsOf(res)).toEqual(MCP_CORS);
    expect(await res.text()).toContain('"protocolVersion":"2025-06-18"');
  });

  it("2026-07-28 の tools/list は 200(JSON)と固定の CORS ヘッダー", async () => {
    const res = await worker.fetch(MCP_URL, {
      method: "POST",
      headers: { ...auth(), ...JSON_HEADERS, ...MODERN_HEADERS },
      body: modernToolsList,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/json");
    expect(corsOf(res)).toEqual(MCP_CORS);
    expect(await res.text()).toContain('"name":"logbutler_');
  });

  it("壊れた JSON は 400 Parse error と固定の CORS ヘッダー", async () => {
    const res = await worker.fetch(MCP_URL, {
      method: "POST",
      headers: { ...auth(), ...JSON_HEADERS },
      body: "{not json",
    });
    expect(res.status).toBe(400);
    expect(corsOf(res)).toEqual(MCP_CORS);
    expect(((await res.json()) as { error: { code: number } }).error.code).toBe(-32700);
  });
});

describe("Origin の検証(localhost 系だけを許す)", () => {
  it("localhost の Origin は通る(旧版・2026 とも)。CORS は固定の値 + OAuthProvider の追記", async () => {
    for (const headers of [JSON_HEADERS, { ...JSON_HEADERS, ...MODERN_HEADERS }]) {
      const res = await worker.fetch(MCP_URL, {
        method: "POST",
        headers: { ...auth(), ...headers, Origin: LOCALHOST },
        body: "Mcp-Method" in headers ? modernToolsList : legacyInitialize,
      });
      expect(res.status).toBe(200);
      expect(corsOf(res)).toEqual(MCP_CORS_WITH_ORIGIN);
    }
  });

  it("localhost 以外の Origin(自オリジンを含む)は、メソッドやレーンによらず 403 Invalid Origin", async () => {
    const cases: [string, RequestInit][] = [
      [FOREIGN, { method: "POST", headers: { ...JSON_HEADERS }, body: legacyInitialize }],
      [
        FOREIGN,
        { method: "POST", headers: { ...JSON_HEADERS, ...MODERN_HEADERS }, body: modernToolsList },
      ],
      [ORIGIN, { method: "POST", headers: { ...JSON_HEADERS }, body: legacyInitialize }],
      [FOREIGN, { method: "GET", headers: { Accept: "text/event-stream" } }],
      [FOREIGN, { method: "DELETE" }],
    ];
    for (const [origin, init] of cases) {
      const res = await worker.fetch(MCP_URL, {
        ...init,
        headers: { ...auth(), ...(init.headers as Record<string, string>), Origin: origin },
      });
      expect(res.status, `${init.method} Origin=${origin}`).toBe(403);
      expect(res.headers.get("Content-Type")).toBe("application/json");
      expect(corsOf(res)).toEqual(MCP_CORS_WITH_ORIGIN);
      expect(await res.json()).toEqual(invalidOrigin(new URL(origin).hostname));
    }
  });
});

describe("/mcp 以外のパス", () => {
  it("/mcp の配下(OAuthProvider は apiHandler に渡す)は 404 Not Found と固定の CORS ヘッダー", async () => {
    for (const init of [
      { method: "POST", headers: { ...auth(), ...JSON_HEADERS }, body: legacyInitialize },
      { method: "GET", headers: auth() },
    ]) {
      const res = await worker.fetch(`${MCP_URL}/x`, init);
      expect(res.status).toBe(404);
      expect(corsOf(res)).toEqual(MCP_CORS);
      expect(await res.text()).toBe("Not Found");
    }
  });
});

describe("ハンドラの外で作る応答には固定の CORS ヘッダーが付かない", () => {
  it("不正な toolsets は 400 invalid_query(CORS ヘッダーなし)", async () => {
    const res = await worker.fetch(`${MCP_URL}?toolsets=bogus`, {
      method: "POST",
      headers: { ...auth(), ...JSON_HEADERS },
      body: legacyInitialize,
    });
    expect(res.status).toBe(400);
    expect(corsOf(res)).toEqual({});
    expect(((await res.json()) as { error: string }).error).toBe("invalid_query");
  });

  it("Backlog の 401 は HTTP 401 + invalid_token。Origin があれば OAuthProvider の CORS だけが付く", async () => {
    mockOutboundFetch({
      [`GET ${BACKLOG_HOST}/api/v2/users/myself`]: () => jsonResponse({}, 401),
    });
    for (const origin of [undefined, LOCALHOST]) {
      const res = await worker.fetch(MCP_URL, {
        method: "POST",
        headers: { ...auth(), ...JSON_HEADERS, ...(origin ? { Origin: origin } : {}) },
        body: legacyUserMe,
      });
      expect(res.status).toBe(401);
      expect(res.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
      expect(corsOf(res)).toEqual(origin ? oauthCors(origin) : {});
      expect(await res.json()).toEqual({ error: "invalid_token" });
    }
  });
});
