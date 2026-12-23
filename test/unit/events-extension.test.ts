import { EventsExtension } from "@modelcontextprotocol/server/ext/events";
import { describe, expect, it, vi } from "vitest";
import { BacklogApiError } from "../../src/backlog/errors";
import { encodeCursor, principalHash } from "../../src/events/cursor";
import {
  createEventsExtension,
  missingSubscriptionState,
  NOTIFICATION_EVENT,
} from "../../src/events/extension";

describe("購読の状態が無いとき(SDK の順序では起きないはず)", () => {
  it("stream が終わる種類(unsupported)の EventsError にする(終わらない種類だと 30 秒ごとにエラーを出し続ける)", () => {
    const error = missingSubscriptionState();
    expect(error.kind).toBe("unsupported");
    expect(error.message).not.toMatch(/token|SECRET/i);
  });
});

/** createEventsExtension が登録する check の定義を取り出す(SDK の stream を通さずに check を呼ぶ)。 */
function captureDefinitions() {
  type Ctx = { subscriptionId: string; signal: AbortSignal };
  const defs = new Map<
    string,
    {
      onSubscribe: (ctx: Ctx, args: unknown) => void;
      check: (ctx: Ctx, args: unknown, cursor: string | null) => Promise<unknown>;
    }
  >();
  const original = EventsExtension.prototype.registerEvent;
  vi.spyOn(EventsExtension.prototype, "registerEvent").mockImplementation(function (
    this: EventsExtension,
    name: string,
    def: never,
  ) {
    defs.set(name, def);
    return original.call(this, name, def);
  } as never);
  return defs;
}

describe("開始時の check の 429(Carbon の指摘 5)", () => {
  async function startWith429(advanceTo: (deadline: number) => number) {
    const defs = captureDefinitions();
    let clock = 1_000_000;
    const deps = {
      spaceHost: "example.backlog.com",
      backlogUserId: 42,
      backlogExpiresAtMs: clock + 60_000,
      runtime: { checkIntervalMs: 30_000, maxLifetimeMs: 60_000 },
      now: () => clock,
      log: () => {},
      onBacklogUnauthorized: () => {},
      markStale: async () => {},
      disconnect: () => {},
      createClient: () =>
        ({
          request: async () => {
            // 取得の途中で時刻が進み、Backlog は 429 を返す
            clock = advanceTo(1_000_000 + 60_000);
            throw new BacklogApiError(429);
          },
        }) as never,
    };
    createEventsExtension(deps);
    vi.restoreAllMocks();
    const def = defs.get(NOTIFICATION_EVENT);
    if (!def) throw new Error("not registered");
    const controller = new AbortController();
    const ctx = { subscriptionId: "sub-1", signal: controller.signal };
    def.onSubscribe(ctx, {});
    const cursor = encodeCursor(
      {
        name: NOTIFICATION_EVENT,
        args: {},
        principal: await principalHash("example.backlog.com", 42),
      },
      { notifications: 5 },
    );
    try {
      return await def.check(ctx, {}, cursor);
    } finally {
      controller.abort();
    }
  }

  it("cursor つきの開始時の 429 で、締め切りを過ぎていたら SSE を開かずに締め切りのエラーにする", async () => {
    await expect(startWith429((deadline) => deadline)).rejects.toMatchObject({
      data: { reason: "deadline" },
    });
  });

  it("締め切り前なら、従来どおり同じ cursor を返して stream を開く(待ちのあいだは呼ばない)", async () => {
    await expect(startWith429((deadline) => deadline - 1)).resolves.toMatchObject({ events: [] });
  });
});

describe("check の途中の切断(verifier の指摘)", () => {
  it("中断したら次のページを呼ばず、cursor を進めず、失敗として数えない", async () => {
    const defs = captureDefinitions();
    const controller = new AbortController();
    const logged: Record<string, unknown>[] = [];
    let calls = 0;
    createEventsExtension({
      spaceHost: "example.backlog.com",
      backlogUserId: 42,
      backlogExpiresAtMs: Date.now() + 60_000,
      runtime: { checkIntervalMs: 30_000, maxLifetimeMs: 60_000 },
      log: (entry) => logged.push(entry),
      onBacklogUnauthorized: () => {},
      markStale: async () => {},
      disconnect: () => {},
      createClient: () =>
        ({
          request: async () => {
            calls++;
            // 1 ページ目の応答待ちの間にクライアントが切断する。ページは満杯で続きがある。
            controller.abort();
            return Array.from({ length: 100 }, (_, i) => ({ id: 1000 - i }));
          },
        }) as never,
    });
    vi.restoreAllMocks();
    const def = defs.get(NOTIFICATION_EVENT);
    if (!def) throw new Error("not registered");
    const ctx = { subscriptionId: "sub-1", signal: controller.signal };
    def.onSubscribe(ctx, {});
    const cursor = encodeCursor(
      {
        name: NOTIFICATION_EVENT,
        args: {},
        principal: await principalHash("example.backlog.com", 42),
      },
      { notifications: 5 },
    );
    await expect(def.check(ctx, {}, cursor)).resolves.toEqual({ events: [], cursor });
    expect(calls).toBe(1);
    expect(logged.filter((l) => l.event === "events_check")).toEqual([]);
  });
});
