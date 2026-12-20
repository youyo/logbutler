import { describe, expect, it } from "vitest";
import { missingSubscriptionState } from "../../src/events/extension";

describe("購読の状態が無いとき(SDK の順序では起きないはず)", () => {
  it("stream が終わる種類(unsupported)の EventsError にする(終わらない種類だと 30 秒ごとにエラーを出し続ける)", () => {
    const error = missingSubscriptionState();
    expect(error.kind).toBe("unsupported");
    expect(error.message).not.toMatch(/token|SECRET/i);
  });
});
