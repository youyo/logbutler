import { describe, expect, it } from "vitest";
import { CursorError, decodeCursor, encodeCursor, principalHash } from "../../src/events/cursor";

const binding = {
  name: "backlog.activity",
  args: { scope: "project", project_keys: ["PROJ"] },
  principal: "p-hash",
};

const b64 = (s: string) => btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

describe("cursor(署名なし。版・イベント名・正規化した arguments・space と利用者のハッシュ・取得元ごとの位置)", () => {
  it("往復できる", () => {
    const cursor = encodeCursor(binding, { "10": 555, "11": 0 });
    expect(typeof cursor).toBe("string");
    expect(decodeCursor(cursor, binding)).toEqual({ "10": 555, "11": 0 });
  });

  it("中身に利用者 ID・space のホスト・トークンを素のまま持たない(ハッシュだけ)", () => {
    const text = atob(encodeCursor(binding, { "10": 1 }).replace(/-/g, "+").replace(/_/g, "/"));
    expect(JSON.parse(text)).toEqual({
      v: 1,
      n: "backlog.activity",
      a: { scope: "project", project_keys: ["PROJ"] },
      u: "p-hash",
      p: { "10": 1 },
    });
  });

  it.each([
    ["イベント名が違う", { ...binding, name: "backlog.notification" }],
    ["arguments が違う", { ...binding, args: { scope: "project", project_keys: ["OTHER"] } }],
    ["利用者(space)が違う", { ...binding, principal: "other-hash" }],
  ])("%s cursor は拒否する", (_label, other) => {
    const cursor = encodeCursor(binding, { "10": 1 });
    expect(() => decodeCursor(cursor, other)).toThrow(CursorError);
  });

  it.each([
    ["base64 でない", "!!!"],
    ["JSON でない", b64("not json")],
    [
      "版が違う",
      b64(JSON.stringify({ v: 2, n: binding.name, a: binding.args, u: "p-hash", p: {} })),
    ],
    [
      "位置が負",
      b64(JSON.stringify({ v: 1, n: binding.name, a: binding.args, u: "p-hash", p: { "10": -1 } })),
    ],
    [
      "位置が小数",
      b64(
        JSON.stringify({ v: 1, n: binding.name, a: binding.args, u: "p-hash", p: { "10": 1.5 } }),
      ),
    ],
    [
      "位置が配列",
      b64(JSON.stringify({ v: 1, n: binding.name, a: binding.args, u: "p-hash", p: [1] })),
    ],
    ["長すぎる", "a".repeat(5000)],
  ])("壊れた値(%s)は拒否する", (_label, cursor) => {
    expect(() => decodeCursor(cursor, binding)).toThrow(CursorError);
  });

  it("principalHash は space と利用者で変わり、値そのものを含まない", async () => {
    const a = await principalHash("example.backlog.com", 42);
    const b = await principalHash("example.backlog.com", 43);
    const c = await principalHash("other.backlog.com", 42);
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(new Set([a, b, c]).size).toBe(3);
    expect(a).toBe(await principalHash("example.backlog.com", 42));
  });
});
