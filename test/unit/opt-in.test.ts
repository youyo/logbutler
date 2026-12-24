/**
 * /mcp の opt-in クエリ(events は ADR 0022、skills は ADR 0023)。解釈は `src/mcp/opt-in.ts` の 1 か所に閉じ込める
 * (P3 が落ちたときの作り直しを小さくするため)。既定は有効で、`=false` だけが無効。
 * 不正値・綴り違い・重複は QueryError(api-handler が 400 にする)。関係のないクエリは無視する(ADR 0008)。
 */
import { describe, expect, it } from "vitest";
import { QueryError } from "../../src/errors";
import { parseOptIn } from "../../src/mcp/opt-in";

const parse = (query: string) => parseOptIn(new URL(`https://logbutler.test/mcp${query}`));
/** クエリで指定しないときの値。 */
const DEFAULT = { events: true, skills: true };
const OFF = { events: false, skills: false };

describe("parseOptIn: events と skills に共通", () => {
  it("クエリが無ければどちらも有効", () => {
    expect(parse("")).toEqual(DEFAULT);
  });

  it("false は指定した機能だけを無効にする", () => {
    expect(parse("?events=false")).toEqual({ events: false, skills: true });
    expect(parse("?skills=false")).toEqual({ events: true, skills: false });
    expect(parse("?events=false&skills=false")).toEqual(OFF);
  });

  it("両方を指定すれば指定どおりになる(順序は問わない)", () => {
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
    expect(parse("?optimize_context=true&toolsets=wiki")).toEqual(DEFAULT);
    expect(parse("?events=false&skills=false&optimize_context=true")).toEqual(OFF);
  });

  it.each(["constructor", "__proto__", "toString"])(
    "オブジェクトの組み込みの名前と同じキー %s も、関係のないクエリとして無視する",
    (key) => {
      expect(parse(`?${key}=1`)).toEqual(DEFAULT);
      expect(parse(`?events=false&skills=false&${key}=1`)).toEqual(OFF);
    },
  );
});

describe("parseOptIn: events", () => {
  it.each([
    ["?events=true", true],
    ["?events=TRUE", true],
    ["?events=false", false],
    ["?events=FALSE", false],
    ["?events=%20false%20", false],
    ["?events=", true],
    ["?toolsets=issue&events=true&read_only=true", true],
    ["?toolsets=issue&events=false&read_only=true", false],
  ])("%s → events=%s(skills は既定の有効のまま)", (query, events) => {
    expect(parse(query)).toEqual({ events, skills: true });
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
    "?event=false",
    "?Events=false",
  ])("綴り違い %s は QueryError で、正しいキーを示す", (query) => {
    expect(() => parse(query)).toThrow(QueryError);
    expect(() => parse(query)).toThrow(/events/);
  });

  it.each(["?events_enabled=true", "?eventsource=x", "?event_id=1", "?eventual=true"])(
    "決めた綴り(event / events の表記ゆれ)と一致しないキー %s は、event で始まっても無視する(ADR 0008)",
    (query) => {
      expect(parse(query)).toEqual(DEFAULT);
      expect(parse(query.replace(/=.*/, "=false"))).toEqual(DEFAULT);
      expect(parse(`${query}&events=false`)).toEqual({ events: false, skills: true });
    },
  );
});

describe("parseOptIn: skills", () => {
  it("クエリが無ければ skills は有効", () => {
    expect(parse("").skills).toBe(true);
  });

  it("skills=true で有効、skills=false で無効(events は既定の有効のまま)", () => {
    expect(parse("?skills=true")).toEqual(DEFAULT);
    expect(parse("?skills=false")).toEqual({ events: true, skills: false });
  });

  it("大文字・前後の空白は read_only と同じく許す", () => {
    expect(parse("?skills=TRUE")).toEqual(DEFAULT);
    expect(parse("?skills=%20true%20")).toEqual(DEFAULT);
    expect(parse("?skills=False")).toEqual({ events: true, skills: false });
    expect(parse("?skills=%20false%20")).toEqual({ events: true, skills: false });
  });

  it("空の値は省略と同じで有効(read_only の空と同じ扱い)", () => {
    expect(parse("?skills=")).toEqual(DEFAULT);
    expect(parse("?skills")).toEqual(DEFAULT);
    expect(parse("?events=&skills=")).toEqual(DEFAULT);
  });

  it("toolsets / read_only・Portal の未知のクエリと併用できる", () => {
    expect(parse("?toolsets=issue&read_only=true&skills=true&optimize_context=1")).toEqual(DEFAULT);
    expect(parse("?toolsets=issue&read_only=true&skills=false&optimize_context=1")).toEqual({
      events: true,
      skills: false,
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
    "決めた綴りの表記ゆれ %s は、true でも false でも QueryError(黙って既定にしない)",
    (key) => {
      expect(() => parse(`?${encodeURIComponent(key)}=true`)).toThrow(QueryError);
      expect(() => parse(`?${encodeURIComponent(key)}=false`)).toThrow(QueryError);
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
  ])("決めた綴りでない関係のないキー %s は無視する(有効にも無効にもしない)", (key) => {
    const k = encodeURIComponent(key);
    expect(parse(`?${k}=true`)).toEqual(DEFAULT);
    expect(parse(`?${k}=false`)).toEqual(DEFAULT);
    expect(parse(`?skills=false&${k}=true`)).toEqual({ events: true, skills: false });
  });

  it("SKILLS=true・skill=true は 400 にする。skills[]=false は無視されて有効のまま", () => {
    for (const q of ["?SKILLS=true", "?skill=true"]) {
      expect(() => parse(q)).toThrow(QueryError);
    }
    expect(parse("?skills[]=false")).toEqual(DEFAULT);
  });

  it("綴り違いのメッセージは正しいキーを示す", () => {
    expect(() => parse("?skill=true")).toThrow(/"skills"/);
  });

  it("skill を含まない関係のないキーは無視する", () => {
    expect(parse("?kill=1&ski=2")).toEqual(DEFAULT);
  });
});
