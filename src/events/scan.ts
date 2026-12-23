/**
 * Events の取得の走査(ADR 0022。cto 決裁 第 3 報・第 4 報と追補)。Backlog の呼び出しは fetchPage に任せる純粋な手順。
 *
 * activity(desc。アクティビティは追記だけの記録):
 * - 新しい順に取り、位置の ID 以下に届いたら止める。次のページは maxId = 最後に見た ID(包含でも排他でも取りこぼさない。
 *   包含なら先頭の重複を捨てる)
 * - ID が降順でない・前のページより新しい ID が出たら OrderViolationError(配らずに stream を閉じる)
 * - ページ上限に達したら、取れた分を返し、位置を最新へ進め、truncated を付ける
 *
 * notification(並びを仮定しない):
 * - ID が位置より大きいものを新着、位置以下は既知として読み飛ばす
 * - 新着が 1 件も無いページ、短いページ、ページ上限のどれかで止める。位置は見た ID の最大値まで進める
 * - 新着より前に既知の ID が現れた件数を返す(診断ログだけに出す。クライアントには出さない)
 *
 * 位置は max で進めるので、後ろへは戻らない。
 */

export interface IdItem {
  id: number;
}

export type FetchPage<T> = (page: { maxId?: number; count: number }) => Promise<T[]>;

export interface ScanOptions {
  maxPages: number;
  pageSize: number;
}

export interface ScanResult<T> {
  /** 新着(古い順)。 */
  items: T[];
  /** 次の位置。 */
  position: number;
  /** 欠落がある・ありうる(ページ上限で止めた、notification の並びが崩れていて先へ進めなかった、不正な ID を捨てた)。 */
  truncated: boolean;
  /** 安全な整数でない ID を捨てた件数(診断ログ用)。 */
  invalidIds: number;
}

/** ID として使える値か(正の安全な整数)。それ以外は捨てて数える(位置が NaN にならないように)。 */
export const isValidId = (id: unknown): id is number =>
  typeof id === "number" && Number.isSafeInteger(id) && id > 0;

export class OrderViolationError extends Error {
  constructor() {
    super("Backlog returned activities out of descending ID order");
    this.name = "OrderViolationError";
  }
}

export interface ActivityScanResult<T> extends ScanResult<T> {
  /** 最新の ID が位置より小さかった(削除など)。閉じずに診断ログだけに出す(閉じると再接続を繰り返すため)。 */
  behindPosition: boolean;
}

export async function scanActivities<T extends IdItem>(
  fetchPage: FetchPage<T>,
  from: number,
  options: ScanOptions,
): Promise<ActivityScanResult<T>> {
  const fresh: T[] = []; // 新しい順
  let last: number | undefined;
  let maxId: number | undefined;
  let invalidIds = 0;
  let behindPosition = false;
  const done = (truncated: boolean): ActivityScanResult<T> => ({
    items: [...fresh].reverse(),
    position: Math.max(from, fresh[0]?.id ?? from),
    // 安全な整数でない ID を捨てた check は、配れなかった項目があるので欠落の可能性として truncated にする。
    truncated: truncated || invalidIds > 0,
    invalidIds,
    behindPosition,
  });

  for (let page = 0; page < options.maxPages; page++) {
    const batch = await fetchPage(
      maxId === undefined ? { count: options.pageSize } : { maxId, count: options.pageSize },
    );
    let reachedPosition = false;
    let firstInPage = true;
    for (const item of batch) {
      if (!isValidId(item.id)) {
        invalidIds++;
        continue;
      }
      if (last === undefined && item.id < from) behindPosition = true;
      if (last !== undefined) {
        // maxId が包含なら、前のページの最後がもう一度先頭に来る。
        if (page > 0 && firstInPage && item.id === last) {
          firstInPage = false;
          continue;
        }
        if (item.id >= last) throw new OrderViolationError();
      }
      firstInPage = false;
      last = item.id;
      if (item.id <= from) {
        reachedPosition = true;
        break;
      }
      fresh.push(item);
    }
    if (reachedPosition || batch.length < options.pageSize || last === undefined) {
      return done(false);
    }
    if (page === options.maxPages - 1) return done(true);
    maxId = last;
  }
  return done(false);
}

export interface NotificationScanResult<T> extends ScanResult<T> {
  /** 新着より前に既知の ID が現れた件数(診断ログ用)。 */
  knownBeforeNew: number;
  /** ページの中で ID が降順でなかった箇所の数(診断ログ用)。 */
  outOfOrder: number;
}

/**
 * notification の走査。要求は order=desc(拡張が付ける)。
 * - 新着は ID が位置より大きいもの。位置以下は既知として読み飛ばす
 * - 新着の無いページ・短いページ・ページ上限で止める。位置は見た ID の最大値へ進める
 * - ページの中で ID が降順でなければ、次のページ(maxId = そのページの最小の ID)へは進まない。続きを読むはずだった
 *   (新着があり、満杯の)ページなら truncated を付ける。取れた分は配る
 */
export async function scanNotifications<T extends IdItem>(
  fetchPage: FetchPage<T>,
  from: number,
  options: ScanOptions,
): Promise<NotificationScanResult<T>> {
  const seen = new Map<number, T>();
  let position = from;
  let knownBeforeNew = 0;
  let outOfOrder = 0;
  let invalidIds = 0;
  let maxId: number | undefined;
  const done = (truncated: boolean): NotificationScanResult<T> => ({
    items: [...seen.values()].sort((a, b) => a.id - b.id),
    position,
    truncated: truncated || invalidIds > 0,
    knownBeforeNew,
    outOfOrder,
    invalidIds,
  });

  for (let page = 0; page < options.maxPages; page++) {
    const batch = await fetchPage(
      maxId === undefined ? { count: options.pageSize } : { maxId, count: options.pageSize },
    );
    let freshInPage = 0;
    let knownSeen = false;
    let disordered = false;
    let previous: number | undefined;
    let minId = Number.POSITIVE_INFINITY;
    for (const item of batch) {
      if (!isValidId(item.id)) {
        invalidIds++;
        continue;
      }
      if (previous !== undefined && item.id >= previous) {
        outOfOrder++;
        disordered = true;
      }
      previous = item.id;
      minId = Math.min(minId, item.id);
      position = Math.max(position, item.id);
      if (item.id > from) {
        if (seen.has(item.id)) continue;
        seen.set(item.id, item);
        freshInPage++;
        if (knownSeen) knownBeforeNew++;
      } else {
        knownSeen = true;
      }
    }
    // 並びが崩れていないページで最小の ID が位置以下なら、次のページ(maxId ≤ 位置)に新着は無い(Carbon の指摘 3)。
    if (freshInPage === 0 || batch.length < options.pageSize || (!disordered && minId <= from)) {
      return done(false);
    }
    if (disordered || page === options.maxPages - 1) return done(true);
    maxId = minId;
  }
  return done(false);
}

/** 「今から」の位置(activity): order=desc の先頭 1 件の ID。無い・不正なら 0。 */
export async function latestActivityPosition<T extends IdItem>(
  fetchPage: FetchPage<T>,
): Promise<number> {
  const [latest] = await fetchPage({ count: 1 });
  return isValidId(latest?.id) ? latest.id : 0;
}

/**
 * 「今から」の位置(notification): 1 ページ(order=desc、100 件)を読んで、その最大の ID(購読を始めたときに観測した位置)。
 * 先頭が最大とは限らない(並びの基準は公式に書かれていない)ので、先頭 1 件では決めない(cto 決裁 第 5 報)。
 * 呼び出しは 1 回。無い・不正な ID だけなら 0。
 */
export async function latestNotificationPosition<T extends IdItem>(
  fetchPage: FetchPage<T>,
  pageSize = 100,
): Promise<number> {
  const batch = await fetchPage({ count: pageSize });
  return batch.reduce((max, item) => (isValidId(item.id) ? Math.max(max, item.id) : max), 0);
}
