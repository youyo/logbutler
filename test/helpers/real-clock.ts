import { vi } from "vitest";

/**
 * 偽の Date(`vi.useFakeTimers({ toFake: ["Date"] })`)の最中でも、fn だけを実時刻で実行し、終わったら元の偽時刻へ戻す。
 *
 * 認可フロー(/register 〜 /token)は実時計で流す必要がある。@cloudflare/workers-oauth-provider は grant を KV に
 * 絶対時刻の expiration(Date.now() + 30 日)で書き、KV(miniflare)はそれを実時計で検証する。偽の Date が実時刻より
 * 過去だと expiration が過去になり、「KV PUT failed: 400 Invalid expiration」で落ちる。
 * 偽の Date でなければ何もせず fn を実行する。
 */
export async function withRealDate<T>(fn: () => Promise<T>): Promise<T> {
  if (!vi.isFakeTimers()) return fn();
  const fakeNow = Date.now();
  vi.useRealTimers();
  try {
    return await fn();
  } finally {
    vi.useFakeTimers({ toFake: ["Date"], now: fakeNow });
  }
}

const PAST_TOLERANCE_MS = 60_000;

/**
 * 偽の Date が実時刻より過去なら即例外にする(認可フローを過去の偽時刻のまま流す事故の再発防止)。
 * 未来方向へ進めるテスト(トークン期限切れの確認など)は弾かない。
 * `vi.useFakeTimers({ toFake: ["Date"] })`(now 省略)は、その時点の実時刻で止まった偽時計になり、直後には実時計の方が
 * 数 ms 進む。これを弾かないよう、許容する遅れを PAST_TOLERANCE_MS とする。KV は expiration が実時刻の 60 秒より先であることを
 * 求め、認可フローで最も短い TTL(認可コードの 10 分)でも 540 秒の余裕があるので、60 秒の遅れまでは実害がない。
 */
export function assertNotPastFakeClock(): void {
  if (!vi.isFakeTimers()) return;
  const fakeNow = Date.now();
  const realNow = vi.getRealSystemTime();
  if (fakeNow < realNow - PAST_TOLERANCE_MS) {
    throw new Error(
      `偽の Date(${new Date(fakeNow).toISOString()})が実時刻(${new Date(realNow).toISOString()})より過去のまま認可フローを流そうとした。` +
        "grant の KV expiration(Date.now() + 30 日)が過去になり「KV PUT failed: 400 Invalid expiration」で落ちる。" +
        "認可フローは test/helpers/real-clock.ts の withRealDate(() => ...) の中で流すこと。",
    );
  }
}
