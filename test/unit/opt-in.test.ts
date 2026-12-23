/**
 * /mcp の opt-in クエリ(events は ADR 0022、skills は ADR 0023)。解釈は `src/mcp/opt-in.ts` の 1 か所に閉じ込める
 * (P3 が落ちたときの作り直しを小さくするため)。既定は無効。
 * 不正値・綴り違い・重複は QueryError(api-handler が 400 にする)。関係のないクエリは無視する(ADR 0008)。
 */
import { describe, expect, it } from "vitest";
import { QueryError } from "../../src/errors";
import { parseOptIn } from "../../src/mcp/opt-in";

const parse = (query: string) => parseOptIn(new URL(`https://logbutler.test/mcp${query}`));
const OFF = { events: false, skills: false };

describe("parseOptIn: events と skills に共通", () => {
  it("クエリが無ければどちらも無効", () => {
    expect(parse("")).toEqual(OFF);
  });

  it("両方を付ければ両方が有効で、片方だけならもう片方は無効のまま(順序は問わない)", () => {
    expect(parse("?skills=true&events=true")).toEqual({ events: true, skills: true });
    expect(parse("?events=true&skills=true")).toEqual({ events: true, skills: true });
    expect(parse("?events=true&skills=false")).toEqual({ events: true, skills: false });
    expect(parse("?events=false&skills=true")).toEqual({ events: false, skills: true });
  });

  it("片方が正しくても、もう片方の不正値・綴り違い・重複は QueryError", () => {
    expect(() => parse("?events=true&skills=yes")).toThrow(/skills/);
    expect(() => parse("?skills=true&events=yes")).toThrow(/events/);
    expect(() => parse("?events=true&skill=true")).toThrow(/"skills"/);
    expect(() => parse("?skills=true&event=true")).toThrow(/"events"/);
    expect(() => parse("?events=true&skills=true&skills=true")).toThrow(/skills は 1 回だけ/);
    expect(() => parse("?skills=true&events=true&events=true")).toThrow(/events は 1 回だけ/);
  });

  it("関係のないクエリ(Portal の optimize_context など)は無視する", () => {
    expect(parse("?optimize_context=true&toolsets=wiki")).toEqual(OFF);
  });

  it.each(["constructor", "__proto__", "toString"])(
    "オブジェクトの組み込みの名前と同じキー %s も、関係のないクエリとして無視する",
    (key) => {
      expect(parse(`?${key}=1`)).toEqual(OFF);
    },
  );
});

describe("parseOptIn: events", () => {
  it.each([
    ["?events=true", true],
    ["?events=TRUE", true],
    ["?events=false", false],
    ["?events=", false],
    ["?toolsets=issue&events=true&read_only=true", true],
  ])("%s → events=%s(skills は無効のまま)", (query, events) => {
    expect(parse(query)).toEqual({ events, skills: false });
  });

  it.each(["?events=yes", "?events=1", "?events=on", "?events=tru"])(
    "読めない値 %s は QueryError",
    (query) => {
      expect(() => parse(query)).toThrow(QueryError);
    },
  );

  it("重複は QueryError", () => {
    expect(() => parse("?events=true&events=true")).toThrow(QueryError);
    expect(() => parse("?events=true&events=false")).toThrow(QueryError);
  });

  it.each([
    "?event=true",
    "?Events=true",
    "?EVENTS=true",
    "?Event=true",
    "?event-s=true",
    "?EVENT_S=true",
  ])("綴り違い %s は QueryError で、正しいキーを示す", (query) => {
    expect(() => parse(query)).toThrow(QueryError);
    expect(() => parse(query)).toThrow(/events/);
  });

  it.each(["?events_enabled=true", "?eventsource=x", "?event_id=1", "?eventual=true"])(
    "決めた綴り(event / events の表記ゆれ)と一致しないキー %s は、event で始まっても無視する(ADR 0008)",
    (query) => {
      expect(parse(query)).toEqual(OFF);
    },
  );
});

describe("parseOptIn: skills", () => {
  it("クエリが無ければ skills は無効", () => {
    expect(parse("")).toEqual(OFF);
  });

  it("skills=true で有効、skills=false で無効", () => {
    expect(parse("?skills=true")).toEqual({ events: false, skills: true });
    expect(parse("?skills=false")).toEqual(OFF);
  });

  it("大文字・前後の空白は read_only と同じく許す", () => {
    expect(parse("?skills=TRUE")).toEqual({ events: false, skills: true });
    expect(parse("?skills=%20true%20")).toEqual({ events: false, skills: true });
  });

  it("空の値は無効(read_only と同じ)", () => {
    expect(parse("?skills=")).toEqual(OFF);
  });

  it("toolsets / read_only・Portal の未知のクエリと併用できる", () => {
    expect(parse("?toolsets=issue&read_only=true&skills=true&optimize_context=1")).toEqual({
      events: false,
      skills: true,
    });
  });

  it.each(["yes", "1", "on", "ture"])("真偽値でない値 skills=%s は QueryError", (v) => {
    expect(() => parse(`?skills=${v}`)).toThrow(QueryError);
  });

  it("2 回指定すると QueryError(同じ値でも)", () => {
    expect(() => parse("?skills=true&skills=true")).toThrow(QueryError);
    expect(() => parse("?skills=true&skills=false")).toThrow(/1 回だけ/);
  });

  it.each(["skill", "Skills", "SKILLS", "skill_s", "skill-s", "SKILL", "Skill_S"])(
    "決めた綴りの表記ゆれ %s=true は QueryError(黙って無効にしない)",
    (key) => {
      expect(() => parse(`?${encodeURIComponent(key)}=true`)).toThrow(QueryError);
    },
  );

  it.each([
    "skils",
    "skills-enabled",
    "enable_skills",
    "skillsets",
    "skillset",
    "skills[]",
    "skills.enabled",
  ])("決めた綴りでない関係のないキー %s=true は無視する(有効にもならない)", (key) => {
    expect(parse(`?${encodeURIComponent(key)}=true`)).toEqual(OFF);
  });

  it("SKILLS=true・skill=true は有効化せず 400 にする。skills[]=true は無視されて無効のまま", () => {
    for (const q of ["?SKILLS=true", "?skill=true"]) {
      expect(() => parse(q)).toThrow(QueryError);
    }
    expect(parse("?skills[]=true")).toEqual(OFF);
  });

  it("綴り違いのメッセージは正しいキーを示す", () => {
    expect(() => parse("?skill=true")).toThrow(/"skills"/);
  });

  it("skill を含まない関係のないキーは無視する", () => {
    expect(parse("?kill=1&ski=2")).toEqual(OFF);
  });
});
