import { afterEach, describe, expect, it, vi } from "vitest";
import { runAuthorizationFlow, setupMocks } from "../helpers/oauth-flow";
import { withRealDate } from "../helpers/real-clock";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const PAST = new Date("2020-10-28T03:00:00Z");

describe("withRealDate", () => {
  it("偽の Date の最中は実時刻で fn を実行し、終わったら元の偽時刻へ戻す", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: PAST });
    const seen = await withRealDate(async () => {
      expect(vi.isFakeTimers()).toBe(false);
      return Date.now();
    });
    expect(Math.abs(seen - vi.getRealSystemTime())).toBeLessThan(60_000);
    expect(vi.isFakeTimers()).toBe(true);
    expect(Math.abs(Date.now() - PAST.getTime())).toBeLessThan(60_000);
  });

  it("fn が例外を投げても元の偽時刻へ戻す", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: PAST });
    await expect(
      withRealDate(async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(vi.isFakeTimers()).toBe(true);
    expect(Math.abs(Date.now() - PAST.getTime())).toBeLessThan(60_000);
  });

  it("偽の Date でなければ何も差し替えず、そのまま実行する", async () => {
    const result = await withRealDate(async () => "ok");
    expect(result).toBe("ok");
    expect(vi.isFakeTimers()).toBe(false);
  });
});

describe("runAuthorizationFlow の偽時計ガード", () => {
  it("偽の現在時刻が実時刻より過去なら、理由つきで即例外にする(KV の expiration が過去になるため)", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: PAST });
    await expect(runAuthorizationFlow()).rejects.toThrow(/withRealDate/);
    await expect(runAuthorizationFlow()).rejects.toThrow(/expiration/);
  });

  it("実時刻から数秒ずれただけの偽時刻(`useFakeTimers()` の直後に実時計が進んだ分)は弾かない", async () => {
    await setupMocks();
    vi.useFakeTimers({ toFake: ["Date"], now: vi.getRealSystemTime() - 5_000 });
    const flow = await runAuthorizationFlow();
    expect(flow.tokenResponse.status).toBe(200);
  });

  it("withRealDate の中なら過去の偽時刻でもガードに掛からず、認可フローが通る", async () => {
    await setupMocks();
    vi.useFakeTimers({ toFake: ["Date"], now: PAST });
    const status = await withRealDate(
      async () => (await runAuthorizationFlow()).tokenResponse.status,
    );
    expect(status).toBe(200);
    expect(Math.abs(Date.now() - PAST.getTime())).toBeLessThan(60_000);
  });
});
