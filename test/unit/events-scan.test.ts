import { describe, expect, it } from "vitest";
import {
  latestActivityPosition,
  latestNotificationPosition,
  OrderViolationError,
  scanActivities,
  scanNotifications,
} from "../../src/events/scan";

interface Item {
  id: number;
}
type Page = { maxId?: number; count: number };

/** 降順の一覧から maxId(包含)と count でページを返す偽の取得。呼び出しを記録する。 */
function descSource(ids: number[]) {
  const calls: Page[] = [];
  const sorted = [...ids].sort((a, b) => b - a);
  const fetchPage = async (page: Page): Promise<Item[]> => {
    calls.push(page);
    return sorted
      .filter((id) => page.maxId === undefined || id <= page.maxId)
      .slice(0, page.count)
      .map((id) => ({ id }));
  };
  return { fetchPage, calls };
}

const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

describe("scanActivities(desc。位置の ID 以下に届いたら止める)", () => {
  it("新着を古い順に返し、位置を最新へ進める。1 ページで済む", async () => {
    const src = descSource([1, 2, 3, 4, 5]);
    const r = await scanActivities(src.fetchPage, 3, { maxPages: 3, pageSize: 100 });
    expect(r.items.map((a) => a.id)).toEqual([4, 5]);
    expect(r.position).toBe(5);
    expect(r.truncated).toBe(false);
    expect(src.calls).toEqual([{ count: 100 }]);
  });

  it("新着が無ければ位置はそのまま", async () => {
    const src = descSource([1, 2, 3]);
    const r = await scanActivities(src.fetchPage, 3, { maxPages: 3, pageSize: 100 });
    expect(r).toEqual({
      items: [],
      position: 3,
      truncated: false,
      invalidIds: 0,
      behindPosition: false,
    });
  });

  it("複数ページを maxId(最後に見た ID。包含でも排他でも取りこぼさない)で遡り、重複は捨てる", async () => {
    const src = descSource(range(1, 25));
    const r = await scanActivities(src.fetchPage, 3, { maxPages: 5, pageSize: 10 });
    expect(r.items.map((a) => a.id)).toEqual(range(4, 25));
    expect(r.position).toBe(25);
    expect(r.truncated).toBe(false);
    expect(src.calls.map((c) => c.maxId)).toEqual([undefined, 16, 7]);
  });

  it("ページ上限に達したら、取れた分を配り、位置を最新へ進め、truncated を付ける", async () => {
    const src = descSource(range(1, 100));
    const r = await scanActivities(src.fetchPage, 3, { maxPages: 2, pageSize: 10 });
    expect(r.items.map((a) => a.id)).toEqual(range(82, 100));
    expect(r.position).toBe(100);
    expect(r.truncated).toBe(true);
    expect(src.calls).toHaveLength(2);
  });

  it("ID が降順でなければ OrderViolationError(配らずに閉じる)", async () => {
    const fetchPage = async () => [{ id: 9 }, { id: 10 }, { id: 8 }];
    await expect(scanActivities(fetchPage, 1, { maxPages: 3, pageSize: 100 })).rejects.toThrow(
      OrderViolationError,
    );
  });

  it("次のページが前のページの最後より新しい ID を返したら OrderViolationError", async () => {
    let n = 0;
    const fetchPage = async () => {
      n++;
      return n === 1 ? [{ id: 20 }, { id: 19 }] : [{ id: 25 }, { id: 18 }];
    };
    await expect(scanActivities(fetchPage, 1, { maxPages: 3, pageSize: 2 })).rejects.toThrow(
      OrderViolationError,
    );
  });

  it("最新の ID が位置より小さい(削除など)ときは閉じずに、behindPosition だけを立てる", async () => {
    const src = descSource([5, 6, 8]);
    const r = await scanActivities(src.fetchPage, 10, { maxPages: 3, pageSize: 100 });
    expect(r).toEqual({
      items: [],
      position: 10,
      truncated: false,
      invalidIds: 0,
      behindPosition: true,
    });
  });

  it("安全な整数でない ID は捨てて数える(位置が NaN にならない)", async () => {
    const fetchPage = async () => [
      { id: 12 },
      { id: Number.NaN },
      { id: 11.5 },
      { id: 2 ** 60 },
      { id: 11 },
    ];
    const r = await scanActivities(fetchPage, 10, { maxPages: 3, pageSize: 100 });
    expect(r.items.map((a) => a.id)).toEqual([11, 12]);
    expect(r.position).toBe(12);
    expect(r.invalidIds).toBe(3);
    // 捨てた項目は配れないので、欠落の可能性として truncated を付ける
    expect(r.truncated).toBe(true);
  });

  it("latestActivityPosition: 最新 1 件の ID(無ければ 0)", async () => {
    expect(await latestActivityPosition(descSource([3, 9, 4]).fetchPage)).toBe(9);
    expect(await latestActivityPosition(descSource([]).fetchPage)).toBe(0);
    const src = descSource([1]);
    await latestActivityPosition(src.fetchPage);
    expect(src.calls).toEqual([{ count: 1 }]);
  });
});

describe("scanNotifications(並びを仮定しない)", () => {
  /** 指定した並び(順不同)のまま返す。maxId は包含で絞る。 */
  function listSource(order: number[]) {
    const calls: Page[] = [];
    const fetchPage = async (page: Page): Promise<Item[]> => {
      calls.push(page);
      return order
        .filter((id) => page.maxId === undefined || id <= page.maxId)
        .slice(0, page.count)
        .map((id) => ({ id }));
    };
    return { fetchPage, calls };
  }

  it("位置より大きい ID を新着として古い順に返し、位置は見た最大へ進める", async () => {
    const src = listSource([12, 11, 10, 9]);
    const r = await scanNotifications(src.fetchPage, 10, { maxPages: 3, pageSize: 100 });
    expect(r.items.map((n) => n.id)).toEqual([11, 12]);
    expect(r.position).toBe(12);
    expect(r.truncated).toBe(false);
    expect(r.knownBeforeNew).toBe(0);
  });

  it("既知の ID が先頭に動いていても、その後ろの新着を取りこぼさず、件数だけ数える", async () => {
    const src = listSource([5, 12, 3, 11, 10]);
    const r = await scanNotifications(src.fetchPage, 10, { maxPages: 3, pageSize: 100 });
    expect(r.items.map((n) => n.id)).toEqual([11, 12]);
    expect(r.knownBeforeNew).toBe(2);
  });

  it("新着が 1 件も無いページで止める(満杯でも次を読まない)", async () => {
    const src = listSource(range(1, 30).reverse());
    const r = await scanNotifications(src.fetchPage, 30, { maxPages: 3, pageSize: 10 });
    expect(r).toEqual({
      items: [],
      position: 30,
      truncated: false,
      knownBeforeNew: 0,
      outOfOrder: 0,
      invalidIds: 0,
    });
    expect(src.calls).toHaveLength(1);
  });

  it("新着のあるページが満杯なら次のページへ。短いページで止める", async () => {
    const src = listSource(range(1, 25).reverse());
    const r = await scanNotifications(src.fetchPage, 2, { maxPages: 5, pageSize: 10 });
    expect(r.items.map((n) => n.id)).toEqual(range(3, 25));
    expect(r.truncated).toBe(false);
    expect(src.calls.map((c) => c.maxId)).toEqual([undefined, 16, 7]);
  });

  it("並びが崩れていないページの最小の ID が位置以下なら、満杯でも次を読まない(過去の通知が 100 件以上で新着 1 件。Carbon の指摘 3)", async () => {
    const src = listSource(range(1, 1001).reverse());
    const r = await scanNotifications(src.fetchPage, 1000, { maxPages: 3, pageSize: 100 });
    expect(r.items.map((n) => n.id)).toEqual([1001]);
    expect(r.position).toBe(1001);
    expect(r.truncated).toBe(false);
    expect(src.calls).toHaveLength(1);
  });

  it("並びが崩れたページは、最小の ID が位置以下でも truncated(既存の規則のまま)", async () => {
    const order = range(1, 1001).reverse();
    [order[0], order[1]] = [order[1] as number, order[0] as number];
    const src = listSource(order);
    const r = await scanNotifications(src.fetchPage, 1000, { maxPages: 3, pageSize: 100 });
    expect(r.items.map((n) => n.id)).toEqual([1001]);
    expect(r.truncated).toBe(true);
    expect(src.calls).toHaveLength(1);
  });

  it("ページ上限に達したら、取れた分を配り、位置を最新へ進め、truncated を付ける", async () => {
    const src = listSource(range(1, 100).reverse());
    const r = await scanNotifications(src.fetchPage, 3, { maxPages: 2, pageSize: 10 });
    expect(r.items.map((n) => n.id)).toEqual(range(82, 100));
    expect(r.position).toBe(100);
    expect(r.truncated).toBe(true);
  });

  it("ページの中で ID が降順でなければ、次のページへ進まない。取れた分を配り、位置は見た最大へ、truncated を付け、件数を数える", async () => {
    const src = listSource([12, 15, 11, 9, 8, 7]);
    const r = await scanNotifications(src.fetchPage, 10, { maxPages: 3, pageSize: 3 });
    expect(r.items.map((n) => n.id)).toEqual([11, 12, 15]);
    expect(r.position).toBe(15);
    expect(r.truncated).toBe(true);
    expect(r.outOfOrder).toBe(1);
    expect(src.calls).toHaveLength(1);
  });

  it("安全な整数でない ID は捨てて数える", async () => {
    const src = listSource([]);
    const fetchPage = async () => [{ id: 12 }, { id: Number.NaN }, { id: -1 }, { id: 11 }];
    const r = await scanNotifications(fetchPage, 10, { maxPages: 3, pageSize: 100 });
    expect(r.items.map((n) => n.id)).toEqual([11, 12]);
    expect(r.position).toBe(12);
    expect(r.invalidIds).toBe(2);
    expect(r.truncated).toBe(true);
    expect(src.calls).toHaveLength(0);
  });

  it("latestNotificationPosition: 1 ページ(100 件)を読んで最大の ID(先頭が最大でなくても。無ければ 0。不正な ID は捨てる)", async () => {
    const src = listSource([3, 9, 4]);
    expect(await latestNotificationPosition(src.fetchPage)).toBe(9);
    expect(src.calls).toEqual([{ count: 100 }]);
    expect(await latestNotificationPosition(listSource([]).fetchPage)).toBe(0);
    expect(await latestNotificationPosition(async () => [{ id: Number.NaN }])).toBe(0);
    expect(
      await latestNotificationPosition(async () => [{ id: 5 }, { id: Number.NaN }, { id: 7 }]),
    ).toBe(7);
  });
});
