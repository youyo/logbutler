/**
 * `/mcp` の HTTP ハンドラ(ADR 0021)。
 *
 * MCP の処理は @modelcontextprotocol/server 自身の `createMcpHandler` に任せる(2026-07-28 レーンと、
 * 既定の `legacy: 'stateless'` による旧版レーン)。SDK のハンドラは Origin / Host の検証も CORS もしない
 * ("deliberately validation-free")ので、移行前に使っていた agents の `createMcpHandler` の外側の振る舞いを
 * ここで同じ順序・同じ値で再現する(移行で振る舞いを変えないため。`test/e2e/mcp-http-surface.test.ts`):
 *
 * 1. パスが route と違えば 404 `Not Found`(OAuthProvider は `/mcp/...` も apiHandler に渡す)
 * 2. localhost 系か `*.workers.dev` のときだけ Host ヘッダーを検証する(403)
 * 3. Origin は localhost 系(と workers.dev の自ホスト)だけを許す(それ以外は自オリジンでも 403)
 * 4. OPTIONS は 200(Worker 全体では OAuthProvider が先に 204 で答えるので、ここには届かない)
 * 5. 例外は 500 の JSON-RPC Internal server error。値を出さない診断ログ `mcp_handler_error` を 1 行出す
 * 6. ハンドラが返す応答には固定の CORS ヘッダー(`MCP_CORS_HEADERS`。agents の既定と同じ値)を付ける
 *
 * ステートレス: リクエストごとにハンドラと McpServer を作る。Durable Objects もセッションも使わない(ADR 0002)。
 */
import {
  createMcpHandler as createSdkMcpHandler,
  hostHeaderValidationResponse,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  type McpHandlerRequestOptions,
  type McpServerFactory,
  originValidationResponse,
} from "@modelcontextprotocol/server";

/** `/mcp` のハンドラ。`fetch` に `parsedBody` を渡すと SDK は本文を読み直さない(`request-body.ts`)。 */
export interface McpRouteHandler {
  fetch(request: Request, options?: McpHandlerRequestOptions): Promise<Response>;
}

/** ハンドラの応答に付ける CORS ヘッダー(移行前の agents の既定と同じ値。ADR 0021)。 */
export const MCP_CORS_HEADERS: Readonly<Record<string, string>> = {
  "Access-Control-Allow-Headers":
    "Content-Type, Accept, Authorization, mcp-session-id, MCP-Protocol-Version, Mcp-Method, Mcp-Name",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Expose-Headers": "mcp-session-id",
  "Access-Control-Max-Age": "86400",
};

function withCors(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(MCP_CORS_HEADERS)) headers.set(name, value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function internalErrorResponse(): Response {
  return Response.json(
    { jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null },
    { status: 500 },
  );
}

/**
 * 例外の診断ログ。Workers Logs で障害を調べるための手がかりで、例外の種類(Error なら name、それ以外は typeof)だけを出す。
 * message・stack・本文・URL のクエリは出さない(Backlog のトークンなどが混ざりうるため)。
 */
function logHandlerError(error: unknown): void {
  console.error(
    JSON.stringify({
      event: "mcp_handler_error",
      error_name: error instanceof Error ? error.name : typeof error,
    }),
  );
}

export function createMcpHandler(
  factory: McpServerFactory,
  options: { route: string },
): McpRouteHandler {
  // SDK は factory の例外を自分で 500 にして投げ直さないので、factory を包んでここで記録する。
  // SDK が投げ直した場合に二重に記録しないよう、記録した例外を覚えておく。
  const logged = new WeakSet<object>();
  const sdkHandler = createSdkMcpHandler(async (ctx) => {
    try {
      return await factory(ctx);
    } catch (error) {
      logHandlerError(error);
      if (typeof error === "object" && error !== null) logged.add(error);
      throw error;
    }
  });

  return {
    async fetch(request, requestOptions) {
      const url = new URL(request.url);
      if (url.pathname !== options.route) {
        return withCors(new Response("Not Found", { status: 404 }));
      }

      const localEndpoint = localhostAllowedHostnames().includes(url.hostname);
      const workersDevEndpoint = url.hostname.endsWith(".workers.dev");
      const acceptedHostnames = localEndpoint
        ? localhostAllowedHostnames()
        : workersDevEndpoint
          ? [url.hostname]
          : undefined;
      const hostRejection = acceptedHostnames
        ? hostHeaderValidationResponse(request, acceptedHostnames)
        : undefined;
      if (hostRejection) return withCors(hostRejection);

      const acceptedOrigins = new Set(localhostAllowedOrigins());
      if (workersDevEndpoint) acceptedOrigins.add(url.hostname);
      const originRejection = originValidationResponse(request, [...acceptedOrigins]);
      if (originRejection) return withCors(originRejection);

      if (request.method === "OPTIONS") {
        return new Response(null, { headers: MCP_CORS_HEADERS });
      }

      try {
        return withCors(await sdkHandler.fetch(request, requestOptions));
      } catch (error) {
        if (!(typeof error === "object" && error !== null && logged.has(error))) {
          logHandlerError(error);
        }
        return withCors(internalErrorResponse());
      }
    },
  };
}
