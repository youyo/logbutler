import { describe, expect, it } from "vitest";
import {
  ACTIVITY_MAX_PAGES_PER_CHECK,
  activityCallBreakdown,
  activityCallBudget,
  DEFAULT_EVENTS_RUNTIME,
  maxChecks,
  NOTIFICATION_MAX_PAGES_PER_CHECK,
  notificationCallBreakdown,
  notificationCallBudget,
  rateLimitBackoffMs,
  StreamClosedError,
  StreamDeadlineError,
  spaceActivityCallBreakdown,
  streamDeadline,
  withDeadline,
  withStop,
} from "../../src/events/lifetime";

describe("stream の締め切り(最も早い時刻。秒とミリ秒をそろえる)", () => {
  const now = 1_800_000_000_000;

  it("既定の間隔は 30 秒、最大寿命は 15 分", () => {
    expect(DEFAULT_EVENTS_RUNTIME).toEqual({ checkIntervalMs: 30_000, maxLifetimeMs: 900_000 });
  });

  it("最大寿命が最も早い", () => {
    expect(
      streamDeadline({
        now,
        authExpiresAtSeconds: now / 1000 + 1800,
        backlogExpiresAtMs: now + 3_600_000,
        maxLifetimeMs: 900_000,
      }),
    ).toBe(now + 900_000);
  });

  it("MCP トークンの期限(秒)が最も早い", () => {
    expect(
      streamDeadline({
        now,
        authExpiresAtSeconds: now / 1000 + 60,
        backlogExpiresAtMs: now + 3_600_000,
        maxLifetimeMs: 900_000,
      }),
    ).toBe(now + 60_000);
  });

  it("Backlog トークンの期限(ミリ秒)が最も早い", () => {
    expect(
      streamDeadline({
        now,
        authExpiresAtSeconds: now / 1000 + 1800,
        backlogExpiresAtMs: now + 5_000,
        maxLifetimeMs: 900_000,
      }),
    ).toBe(now + 5_000);
  });

  it("MCP トークンの期限が無ければ、残りの 2 つで決める", () => {
    expect(
      streamDeadline({ now, backlogExpiresAtMs: now + 3_600_000, maxLifetimeMs: 900_000 }),
    ).toBe(now + 900_000);
  });
});

describe("1 本の stream の最悪の呼び出し回数(ADR 0006。SDK 2.6.0 の push の check の予定に合わせて数える)", () => {
  // SDK の StreamSet: 開始時の check は open の中で即時に 1 回。次の check は、前の check が終わってから
  // 間隔ぶん待つ setTimeout(重ならない)。k 回目の通常の check は開始から k × 間隔より後。
  // 各 fetch の前に締め切りを見るので、Backlog を呼べるのは k × 間隔 < 寿命 の check だけ。
  it("check の回数 = 開始時の 1 回 + 通常の check(ceil(寿命 / 間隔) - 1 回) = ceil(寿命 / 間隔)", () => {
    expect(maxChecks(900_000, 30_000)).toBe(30);
    expect(maxChecks(1_000, 300)).toBe(4);
    expect(maxChecks(100, 300)).toBe(1);
  });

  it("1 回の check で 1 取得元あたりに読むページの上限", () => {
    expect(ACTIVITY_MAX_PAGES_PER_CHECK).toBe(3);
    expect(NOTIFICATION_MAX_PAGES_PER_CHECK).toBe(3);
  });

  it("activity の内訳: プロジェクトの解決 P、開始時の check(「今から」なら P、cursor があれば P × 3)、通常の check", () => {
    expect(activityCallBreakdown({ projects: 5, ...DEFAULT_EVENTS_RUNTIME })).toEqual({
      resolve: 5,
      initial: 15,
      regular: 29 * 5 * 3,
      total: 5 + 15 + 435,
    });
    expect(activityCallBudget({ projects: 5, ...DEFAULT_EVENTS_RUNTIME })).toBe(455);
    expect(activityCallBudget({ projects: 1, ...DEFAULT_EVENTS_RUNTIME })).toBe(91);
  });

  it("notification の内訳: 開始時の check(「今から」なら 1、cursor があれば 3)、通常の check", () => {
    expect(notificationCallBreakdown(DEFAULT_EVENTS_RUNTIME)).toEqual({
      initial: 3,
      regular: 29 * 3,
      total: 90,
    });
    expect(notificationCallBudget(DEFAULT_EVENTS_RUNTIME)).toBe(90);
  });

  it("space の activity の内訳: 解決は無い。開始時の check(「今から」なら 1、cursor があれば 3)、通常の check", () => {
    expect(spaceActivityCallBreakdown(DEFAULT_EVENTS_RUNTIME)).toEqual({
      resolve: 0,
      initial: 3,
      regular: 29 * 3,
      total: 90,
    });
  });

  it("最悪でも Workers Paid の subrequest の上限(1,000)に収まる", () => {
    expect(activityCallBudget({ projects: 5, ...DEFAULT_EVENTS_RUNTIME })).toBeLessThan(1000);
  });
});

describe("withDeadline(各 fetch の前に締め切りを見る)", () => {
  it("締め切りの前は通し、過ぎていたら Backlog を呼ばずに StreamDeadlineError", async () => {
    const calls: string[] = [];
    const client = {
      request: async (_method: string, path: string) => {
        calls.push(path);
        return [];
      },
    };
    let now = 1_000;
    const guarded = withDeadline(client, 2_000, () => now);
    await guarded.request("GET", "/a");
    now = 2_000;
    await expect(guarded.request("GET", "/b")).rejects.toThrow(StreamDeadlineError);
    expect(calls).toEqual(["/a"]);
  });
});

describe("withStop(stream が閉じたあとは Backlog を呼ばない)", () => {
  it("閉じる前は通し、閉じたあとは Backlog を呼ばずに StreamClosedError", async () => {
    const calls: string[] = [];
    const client = {
      request: async (_method: string, path: string) => {
        calls.push(path);
        return [];
      },
    };
    let stopped = false;
    const guarded = withStop(client, () => stopped);
    await guarded.request("GET", "/a");
    stopped = true;
    await expect(guarded.request("GET", "/b")).rejects.toThrow(StreamClosedError);
    expect(calls).toEqual(["/a"]);
  });
});

describe("429 の待ち(push は nextPollMs を見ないので、自前で次に呼んでよい時刻を持つ)", () => {
  it("間隔の 2 倍から倍々で、間隔の 8 倍で止まる", () => {
    expect(rateLimitBackoffMs(1, 30_000)).toBe(60_000);
    expect(rateLimitBackoffMs(2, 30_000)).toBe(120_000);
    expect(rateLimitBackoffMs(3, 30_000)).toBe(240_000);
    expect(rateLimitBackoffMs(9, 30_000)).toBe(240_000);
  });
});
