import { describe, expect, it } from "vitest";
import { QueryError } from "../../src/errors";
import { parseOptIn } from "../../src/mcp/opt-in";

const url = (query: string) => new URL(`https://logbutler.test/mcp${query}`);

describe("parseOptIn(/mcp の URL クエリの opt-in。ADR 0008 / 0022)", () => {
  it("クエリが無ければ events は無効", () => {
    expect(parseOptIn(url(""))).toEqual({ events: false });
  });

  it.each([
    ["?events=true", true],
    ["?events=TRUE", true],
    ["?events=false", false],
    ["?events=", false],
    ["?toolsets=issue&events=true&read_only=true", true],
  ])("%s → events=%s", (query, events) => {
    expect(parseOptIn(url(query)).events).toBe(events);
  });

  it.each(["?events=yes", "?events=1", "?events=on", "?events=tru"])(
    "読めない値 %s は QueryError",
    (query) => {
      expect(() => parseOptIn(url(query))).toThrow(QueryError);
    },
  );

  it("重複は QueryError", () => {
    expect(() => parseOptIn(url("?events=true&events=true"))).toThrow(QueryError);
    expect(() => parseOptIn(url("?events=true&events=false"))).toThrow(QueryError);
  });

  it.each([
    "?event=true",
    "?Events=true",
    "?EVENTS=true",
    "?Event=true",
    "?event-s=true",
    "?EVENT_S=true",
  ])("綴り違い %s は QueryError で、正しいキーを示す", (query) => {
    expect(() => parseOptIn(url(query))).toThrow(QueryError);
    expect(() => parseOptIn(url(query))).toThrow(/events/);
  });

  it.each(["?events_enabled=true", "?eventsource=x", "?event_id=1", "?eventual=true"])(
    "決めた綴り(event / events の表記ゆれ)と一致しないキー %s は、event で始まっても無視する(ADR 0008)",
    (query) => {
      expect(parseOptIn(url(query))).toEqual({ events: false });
    },
  );

  it("関係のないクエリ(Portal の optimize_context など)は無視する", () => {
    expect(parseOptIn(url("?optimize_context=true&toolsets=wiki"))).toEqual({ events: false });
  });
});
