/**
 * SSE の応答(`events/stream`)を、メッセージ単位で読むテスト用の小さなリーダー。
 * テストの終わりには必ず `cancel()` するか、閉じるまで読み切る(残ったタイマーがモックの外れた fetch を呼ばないように)。
 */

// biome-ignore lint/suspicious/noExplicitAny: JSON-RPC のメッセージはテストで形を確かめる
export type SseMessage = any;

export interface SseSession {
  /** 次のメッセージ。stream が閉じたら undefined。timeoutMs を過ぎたら例外。 */
  next(timeoutMs?: number): Promise<SseMessage | undefined>;
  /** pred を満たすメッセージが来るまで読む(そのメッセージを含む)。閉じたらそこまで。 */
  until(pred: (m: SseMessage) => boolean, timeoutMs?: number): Promise<SseMessage[]>;
  /** 閉じるまで読む。 */
  rest(timeoutMs?: number): Promise<SseMessage[]>;
  cancel(): Promise<void>;
  readonly closed: boolean;
}

export function openSse(res: Response): SseSession {
  if (!res.body) throw new Error("SSE の本文が無い");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const queue: SseMessage[] = [];
  let closed = false;

  function drainFrames() {
    for (;;) {
      const at = buffer.indexOf("\n\n");
      if (at < 0) return;
      const frame = buffer.slice(0, at);
      buffer = buffer.slice(at + 2);
      const data = frame
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trim())
        .join("\n");
      if (data !== "") queue.push(JSON.parse(data));
    }
  }

  async function next(timeoutMs = 5_000): Promise<SseMessage | undefined> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (queue.length > 0) return queue.shift();
      if (closed) return undefined;
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`SSE: ${timeoutMs}ms 以内に次のメッセージが来ない`);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const r = await Promise.race([
        reader.read(),
        new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), left);
        }),
      ]).finally(() => clearTimeout(timer));
      if (r === "timeout") continue;
      if (r.done) {
        closed = true;
        buffer += decoder.decode();
        drainFrames();
        continue;
      }
      buffer += decoder.decode(r.value, { stream: true });
      drainFrames();
    }
  }

  return {
    next,
    async until(pred, timeoutMs = 5_000) {
      const out: SseMessage[] = [];
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const m = await next(Math.max(1, deadline - Date.now()));
        if (m === undefined) return out;
        out.push(m);
        if (pred(m)) return out;
      }
    },
    async rest(timeoutMs = 5_000) {
      const out: SseMessage[] = [];
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const m = await next(Math.max(1, deadline - Date.now()));
        if (m === undefined) return out;
        out.push(m);
      }
    },
    async cancel() {
      if (closed) return;
      closed = true;
      await reader.cancel().catch(() => undefined);
    },
    get closed() {
      return closed;
    },
  };
}

export const isEvent = (m: SseMessage) => m?.method === "notifications/events/event";
export const isActive = (m: SseMessage) => m?.method === "notifications/events/active";
export const isTerminated = (m: SseMessage) => m?.method === "notifications/events/terminated";
export const isEventsError = (m: SseMessage) => m?.method === "notifications/events/error";
