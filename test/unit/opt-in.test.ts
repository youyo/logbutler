/**
 * /mcp の opt-in クエリ(ADR 0023)。解釈は `src/mcp/opt-in.ts` の 1 か所に閉じ込める(P3 が落ちたときの作り直しを小さくするため)。
 * 既定は無効。不正値・綴り違い・重複は QueryError(api-handler が 400 にする)。関係のないクエリは無視する。
 */
import { describe, expect, it } from "vitest";
import { QueryError } from "../../src/errors";
import { parseOptIn } from "../../src/mcp/opt-in";

const parse = (query: string) => parseOptIn(new URL(`https://logbutler.test/mcp${query}`));

describe("parseOptIn: skills", () => {
  it("クエリが無ければ skills は無効", () => {
    expect(parse("")).toEqual({ skills: false });
  });

  it("skills=true で有効、skills=false で無効", () => {
    expect(parse("?skills=true")).toEqual({ skills: true });
    expect(parse("?skills=false")).toEqual({ skills: false });
  });

  it("大文字・前後の空白は read_only と同じく許す", () => {
    expect(parse("?skills=TRUE")).toEqual({ skills: true });
    expect(parse("?skills=%20true%20")).toEqual({ skills: true });
  });

  it("空の値は無効(read_only と同じ)", () => {
    expect(parse("?skills=")).toEqual({ skills: false });
  });

  it("toolsets / read_only・Portal の未知のクエリと併用できる", () => {
    expect(parse("?toolsets=issue&read_only=true&skills=true&optimize_context=1")).toEqual({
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
    expect(parse(`?${encodeURIComponent(key)}=true`)).toEqual({ skills: false });
  });

  it("SKILLS=true・skill=true は有効化せず 400 にする。skills[]=true は無視されて無効のまま", () => {
    for (const q of ["?SKILLS=true", "?skill=true"]) {
      expect(() => parse(q)).toThrow(QueryError);
    }
    expect(parse("?skills[]=true")).toEqual({ skills: false });
  });

  it("綴り違いのメッセージは正しいキーを示す", () => {
    expect(() => parse("?skill=true")).toThrow(/"skills"/);
  });

  it("skill を含まない関係のないキーは無視する", () => {
    expect(parse("?kill=1&ski=2")).toEqual({ skills: false });
  });
});
