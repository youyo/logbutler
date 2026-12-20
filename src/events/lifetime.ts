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
}

export const DEFAULT_EVENTS_RUNTIME: Readonly<EventsRuntimeOptions> = {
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

/** 1 本の stream の check の回数の上限 = ceil(寿命 / 間隔) + 1(開始時の check)。 */
export function maxChecks(maxLifetimeMs: number, checkIntervalMs: number): number {
  return Math.ceil(maxLifetimeMs / checkIntervalMs) + 1;
}

/** activity: プロジェクト数(開始時の key → ID の解決) + check の回数 × プロジェクト数 × ページ上限。 */
export function activityCallBudget(input: { projects: number } & EventsRuntimeOptions): number {
  return (
    input.projects +
    maxChecks(input.maxLifetimeMs, input.checkIntervalMs) *
      input.projects *
      ACTIVITY_MAX_PAGES_PER_CHECK
  );
}

/** notification: check の回数 × ページ上限(解決は無い)。 */
export function notificationCallBudget(input: EventsRuntimeOptions): number {
  return maxChecks(input.maxLifetimeMs, input.checkIntervalMs) * NOTIFICATION_MAX_PAGES_PER_CHECK;
}

/** 429 が n 回続いたときの待ち: 間隔の 2 倍から倍々で、間隔の 8 倍まで。 */
export function rateLimitBackoffMs(consecutive429: number, checkIntervalMs: number): number {
  const factor = Math.min(2 ** Math.max(1, consecutive429), 8);
  return checkIntervalMs * factor;
}
