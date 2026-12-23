/**
 * Events の stream の寿命と呼び出しの予算(ADR 0006 / 0022)。
 *
 * - 締め切り = 最も早い時刻: MCP トークンの期限(`ctx.auth.expiresAt` は**秒**)、Backlog トークンの期限
 *   (`backlogExpiresAt` は**ミリ秒**)、最大寿命(15 分)。ミリ秒にそろえて比べる
 * - check の間隔は 30 秒。間隔と最大寿命は、サーバーを作るときのコードの引数で注入する(環境変数にしない。ADR 0008)
 * - 1 本の stream の最悪の呼び出し回数は式で決め、Backlog クライアントの上限にする(超えたら stream を閉じる)
 *   hasMore は使わない(SDK は hasMore のとき間隔を待たずに次の check を呼び、回数が式から外れるため)
 */

export interface EventsRuntimeOptions {
  /** check の間隔(ミリ秒)。 */
  checkIntervalMs: number;
  /** stream の最大寿命(ミリ秒)。 */
  maxLifetimeMs: number;
  /** 1 本の stream の呼び出しの上限を式の値より小さくする(テスト用。予算切れの経路を通すため)。省略時は式の値。 */
  callBudgetOverride?: number;
}

export const DEFAULT_EVENTS_RUNTIME: Readonly<
  Required<Omit<EventsRuntimeOptions, "callBudgetOverride">>
> = {
  checkIntervalMs: 30_000,
  maxLifetimeMs: 15 * 60_000,
};

/** 1 回の check で、取得元 1 つあたりに読むページの上限(1 ページ 100 件)。超えたら truncated。 */
export const ACTIVITY_MAX_PAGES_PER_CHECK = 3;
export const NOTIFICATION_MAX_PAGES_PER_CHECK = 3;
/** Backlog の count の最大値。 */
export const EVENTS_PAGE_SIZE = 100;
/** 取得の失敗がこれだけ続いたら stream を閉じる(429 で Backlog を呼ばずに飛ばした check は数えない)。 */
export const MAX_CONSECUTIVE_ERRORS = 5;

export function streamDeadline(input: {
  now: number;
  /** MCP アクセストークンの期限(Unix 秒)。不明なら undefined。 */
  authExpiresAtSeconds?: number;
  /** Backlog アクセストークンの期限(エポックミリ秒)。 */
  backlogExpiresAtMs: number;
  maxLifetimeMs: number;
}): number {
  const candidates = [input.now + input.maxLifetimeMs, input.backlogExpiresAtMs];
  if (input.authExpiresAtSeconds !== undefined && Number.isFinite(input.authExpiresAtSeconds)) {
    candidates.push(input.authExpiresAtSeconds * 1000);
  }
  return Math.min(...candidates);
}

/**
 * 1 本の stream で Backlog を呼びうる check の回数 = ceil(寿命 / 間隔)。
 *
 * SDK 2.6.0 の push(`node_modules/@modelcontextprotocol/server/dist/ext/events/index.mjs`):
 * - 開始時の check は `StreamSet.open` の中で即時に 1 回(:1946 の `startCheck`)
 * - 次の check は、前の check が終わってから `#scheduleCheck` が間隔ぶんの setTimeout を置く(:2042-2048。
 *   `#check` の最後で次を予約する :2074)。check は重ならない。`hasMore` を返さないので、間隔なしの再 check は無い(:1849)
 * - したがって k 回目の通常の check は開始から k × 間隔より後。各 fetch の前に締め切りを見る(withDeadline)ので、
 *   Backlog を呼べるのは k × 間隔 < 寿命 のとき、つまり k ≤ ceil(寿命 / 間隔) - 1
 */
export function maxChecks(maxLifetimeMs: number, checkIntervalMs: number): number {
  return Math.max(1, Math.ceil(maxLifetimeMs / checkIntervalMs));
}

export interface CallBreakdown {
  /** 開始時の check(cursor があれば通常の走査と同じ。「今から」はそれより少ない)。 */
  initial: number;
  /** 通常の check(開始時の 1 回を除く)。 */
  regular: number;
  total: number;
}

/**
 * activity の内訳。401・429・失敗した呼び出しも 1 回と数える(BacklogClient は fetch の前に数える。maxRetries 0)。
 * - resolve: プロジェクトの key → ID の解決(開始時に P 回)
 * - initial: 「今から」なら P(count=1)、cursor があれば P × ページ上限
 * - regular: (check の回数 - 1) × P × ページ上限
 */
export function activityCallBreakdown(
  input: { projects: number } & EventsRuntimeOptions,
): CallBreakdown & { resolve: number } {
  const perCheck = input.projects * ACTIVITY_MAX_PAGES_PER_CHECK;
  const regular = (maxChecks(input.maxLifetimeMs, input.checkIntervalMs) - 1) * perCheck;
  return {
    resolve: input.projects,
    initial: perCheck,
    regular,
    total: input.projects + perCheck + regular,
  };
}

/** notification の内訳。initial は「今から」なら 1(order=desc の 1 ページを読んで最大の ID)、cursor があればページ上限。 */
export function notificationCallBreakdown(input: EventsRuntimeOptions): CallBreakdown {
  const perCheck = NOTIFICATION_MAX_PAGES_PER_CHECK;
  const regular = (maxChecks(input.maxLifetimeMs, input.checkIntervalMs) - 1) * perCheck;
  return { initial: perCheck, regular, total: perCheck + regular };
}

/** activity の scope=space の内訳。プロジェクトの解決は無く、取得元は space の 1 つ(notification と同じ形)。 */
export function spaceActivityCallBreakdown(
  input: EventsRuntimeOptions,
): CallBreakdown & { resolve: number } {
  const perCheck = ACTIVITY_MAX_PAGES_PER_CHECK;
  const regular = (maxChecks(input.maxLifetimeMs, input.checkIntervalMs) - 1) * perCheck;
  return { resolve: 0, initial: perCheck, regular, total: perCheck + regular };
}

/** activity: P + ceil(寿命/間隔) × P × 3(P = 5、既定で 455)。 */
export function activityCallBudget(input: { projects: number } & EventsRuntimeOptions): number {
  return activityCallBreakdown(input).total;
}

/** notification: ceil(寿命/間隔) × 3(既定で 90)。 */
export function notificationCallBudget(input: EventsRuntimeOptions): number {
  return notificationCallBreakdown(input).total;
}

/** 締め切りを過ぎてから Backlog を呼ぼうとした。 */
export class StreamDeadlineError extends Error {
  constructor() {
    super("The stream reached its deadline");
    this.name = "StreamDeadlineError";
  }
}

/** 各 fetch の前に締め切りを見る。過ぎていたら Backlog を呼ばずに StreamDeadlineError。 */
export function withDeadline<C extends { request: (...args: never[]) => Promise<unknown> }>(
  client: C,
  deadline: number,
  now: () => number,
): C {
  return {
    ...client,
    request: ((...args: Parameters<C["request"]>) => {
      if (now() >= deadline) return Promise.reject(new StreamDeadlineError());
      return client.request(...args);
    }) as C["request"],
  };
}

/** stream が閉じた(クライアントの切断・終了)あとで Backlog を呼ぼうとした。中断であって、Backlog の障害ではない。 */
export class StreamClosedError extends Error {
  constructor() {
    super("The stream is closed");
    this.name = "StreamClosedError";
  }
}

/** 各 fetch の前に stream が閉じていないかを見る。閉じていたら Backlog を呼ばずに StreamClosedError。 */
export function withStop<C extends { request: (...args: never[]) => Promise<unknown> }>(
  client: C,
  isStopped: () => boolean,
): C {
  return {
    ...client,
    request: ((...args: Parameters<C["request"]>) => {
      if (isStopped()) return Promise.reject(new StreamClosedError());
      return client.request(...args);
    }) as C["request"],
  };
}

/** 429 が n 回続いたときの待ち: 間隔の 2 倍から倍々で、間隔の 8 倍まで。 */
export function rateLimitBackoffMs(consecutive429: number, checkIntervalMs: number): number {
  const factor = Math.min(2 ** Math.max(1, consecutive429), 8);
  return checkIntervalMs * factor;
}
