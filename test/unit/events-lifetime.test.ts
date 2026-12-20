import { describe, expect, it } from "vitest";
import {
  ACTIVITY_MAX_PAGES_PER_CHECK,
  activityCallBudget,
  DEFAULT_EVENTS_RUNTIME,
  maxChecks,
  NOTIFICATION_MAX_PAGES_PER_CHECK,
  notificationCallBudget,
  rateLimitBackoffMs,
  streamDeadline,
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

describe("1 本の stream の最悪の呼び出し回数(ADR 0006)", () => {
  it("check の回数 = ceil(寿命 / 間隔) + 1(開始時の check)", () => {
    expect(maxChecks(900_000, 30_000)).toBe(31);
    expect(maxChecks(1_000, 300)).toBe(5);
  });

  it("1 回の check で 1 取得元あたりに読むページの上限", () => {
    expect(ACTIVITY_MAX_PAGES_PER_CHECK).toBe(3);
    expect(NOTIFICATION_MAX_PAGES_PER_CHECK).toBe(3);
  });

  it("activity = プロジェクト数(開始時の解決) + check の回数 × プロジェクト数 × ページ上限", () => {
    expect(activityCallBudget({ projects: 5, ...DEFAULT_EVENTS_RUNTIME })).toBe(5 + 31 * 5 * 3);
    expect(activityCallBudget({ projects: 5, ...DEFAULT_EVENTS_RUNTIME })).toBe(470);
    expect(activityCallBudget({ projects: 1, ...DEFAULT_EVENTS_RUNTIME })).toBe(94);
  });

  it("notification = check の回数 × ページ上限", () => {
    expect(notificationCallBudget(DEFAULT_EVENTS_RUNTIME)).toBe(31 * 3);
    expect(notificationCallBudget(DEFAULT_EVENTS_RUNTIME)).toBe(93);
  });

  it("最悪でも Workers Paid の subrequest の上限(1,000)に収まる", () => {
    expect(activityCallBudget({ projects: 5, ...DEFAULT_EVENTS_RUNTIME })).toBeLessThan(1000);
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
