/**
 * MCP の POST 本文の読み取り。
 *
 * SDK の `createMcpHandler` は本文を自分で読むときに `maxRequestBodySize`（既定 4 MiB）で打ち切り、超えると 413 にする。
 * 4 MiB のファイルを base64 にして JSON に入れると約 5.6 MB なので、issue_attachment_upload が上限ちょうどのファイルを
 * 受け取れない。（移行前の agents の `createMcpHandler` は、この上限を SDK に渡す口を持たなかった。ADR 0021）
 *
 * ここで自前で本文を読み（上限は 8 MiB。超えたら Logbutler の 413 の本文で返す）、パース済みの本文を `parsedBody` として渡す。
 * `parsedBody` を渡すと SDK は本文を読み直さず、サイズ上限も適用しない。壊れた JSON は SDK に任せる（従来どおり 4 MiB の上限）。
 */
import type { McpRouteHandler } from "./http-handler";

/** base64 + JSON のオーバーヘッドを見込んだ、MCP の POST 本文の上限。 */
export const MAX_MCP_REQUEST_BODY_BYTES = 8 * 1024 * 1024;

const tooLarge = () =>
  new Response(JSON.stringify({ error: "payload_too_large" }), {
    status: 413,
    headers: { "Content-Type": "application/json" },
  });

export interface CallMcpHandlerOptions {
  /**
   * パースできた本文を SDK に渡す前に見る(`events/stream` の開始前の検査。ADR 0022)。
   * 応答を返したら SDK を呼ばずにそれを返す。
   */
  beforeHandle?: (parsedBody: unknown) => Promise<Response | undefined>;
}

export async function callMcpHandler(
  handler: McpRouteHandler,
  request: Request,
  options: CallMcpHandlerOptions = {},
): Promise<Response> {
  if (request.method !== "POST" || request.body === null) return handler.fetch(request);

  const declared = Number(request.headers.get("Content-Length"));
  if (Number.isFinite(declared) && declared > MAX_MCP_REQUEST_BODY_BYTES) return tooLarge();

  const bytes = await readCapped(request.body, MAX_MCP_REQUEST_BODY_BYTES);
  if (bytes === undefined) return tooLarge();

  const text = new TextDecoder().decode(bytes);
  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(text);
  } catch {
    // 壊れた JSON は SDK に判断させる（本文は読み終えているので作り直す）。
    return handler.fetch(new Request(request, { body: text }));
  }
  const early = await options.beforeHandle?.(parsedBody);
  if (early) return early;
  return handler.fetch(request, { parsedBody });
}

/** 上限を超えたら読むのをやめて undefined。 */
async function readCapped(
  body: ReadableStream<Uint8Array>,
  max: number,
): Promise<Uint8Array | undefined> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}
