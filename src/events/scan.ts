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
  /** ページ上限で止めた(取りこぼしがありうる)。 */
  truncated: boolean;
}

export class OrderViolationError extends Error {
  constructor() {
    super("Backlog returned activities out of descending ID order");
    this.name = "OrderViolationError";
  }
}

export async function scanActivities<T extends IdItem>(
  fetchPage: FetchPage<T>,
  from: number,
  options: ScanOptions,
): Promise<ScanResult<T>> {
  const fresh: T[] = []; // 新しい順
  let last: number | undefined;
  let maxId: number | undefined;
  const done = (truncated: boolean): ScanResult<T> => ({
    items: [...fresh].reverse(),
    position: Math.max(from, fresh[0]?.id ?? from),
    truncated,
  });

  for (let page = 0; page < options.maxPages; page++) {
    const batch = await fetchPage(
      maxId === undefined ? { count: options.pageSize } : { maxId, count: options.pageSize },
    );
    let reachedPosition = false;
    for (const [index, item] of batch.entries()) {
      if (last !== undefined) {
        // maxId が包含なら、前のページの最後がもう一度先頭に来る。
        if (page > 0 && index === 0 && item.id === last) continue;
        if (item.id >= last) throw new OrderViolationError();
      }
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
}

export async function scanNotifications<T extends IdItem>(
  fetchPage: FetchPage<T>,
  from: number,
  options: ScanOptions,
): Promise<NotificationScanResult<T>> {
  const seen = new Map<number, T>();
  let position = from;
  let knownBeforeNew = 0;
  let maxId: number | undefined;
  const done = (truncated: boolean): NotificationScanResult<T> => ({
    items: [...seen.values()].sort((a, b) => a.id - b.id),
    position,
    truncated,
    knownBeforeNew,
  });

  for (let page = 0; page < options.maxPages; page++) {
    const batch = await fetchPage(
      maxId === undefined ? { count: options.pageSize } : { maxId, count: options.pageSize },
    );
    let freshInPage = 0;
    let knownSeen = false;
    let minId = Number.POSITIVE_INFINITY;
    for (const item of batch) {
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
    if (freshInPage === 0 || batch.length < options.pageSize) return done(false);
    if (page === options.maxPages - 1) return done(true);
    maxId = minId;
  }
  return done(false);
}

/** 「今から」の位置(activity): 最新 1 件の ID。無ければ 0。 */
export async function latestActivityPosition<T extends IdItem>(
  fetchPage: FetchPage<T>,
): Promise<number> {
  const [latest] = await fetchPage({ count: 1 });
  return latest?.id ?? 0;
}

/** 「今から」の位置(notification): 1 ページ(100 件)の最大の ID(並びを仮定しない)。無ければ 0。 */
export async function latestNotificationPosition<T extends IdItem>(
  fetchPage: FetchPage<T>,
  pageSize = 100,
): Promise<number> {
  const batch = await fetchPage({ count: pageSize });
  return batch.reduce((max, item) => Math.max(max, item.id), 0);
}
