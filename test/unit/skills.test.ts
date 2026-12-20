/**
 * MCP で配るスキル(ADR 0023)。本文は Logbutler の MCP ツールを上手に使うための固定の文書で、
 * feedback(ADR 0019)と同じく env・ToolContext・backlog を import しない。
 *
 * ここで固定すること(cto の決裁 第 4 報の追補 2):
 * - 本文に出るツール名が ALL_TOOLS に実在し、必須・任意の宣言に含まれる
 * - frontmatter(name・description)が SDK の規則どおり
 * - スキルが挙げる書き込みツールは、すべて readOnlyHint: false の注釈を持つ(一覧も固定)
 * - 初期の 4 本は Destructive のツールを必須にも任意にも挙げない
 * - 承認の文言を入れず、書き込みツールを挙げるスキルには「確認は注釈とクライアントに任せる」旨の 1 文を入れる
 * - ツール側の安全策を迂回させる文言を書かない
 */
import { skillEntry } from "@modelcontextprotocol/server/ext/skills";
import { describe, expect, it } from "vitest";
import { parseToolConfig, selectTools, type ToolDefinition } from "../../src/mcp/registry";
import { ALL_TOOLS } from "../../src/mcp/tools";
import { issueAttachmentUploadPrepare } from "../../src/mcp/tools/issue-write";
import {
  renderSkillMarkdown,
  SKILL_DOCS,
  selectSkills,
  UNAVAILABLE_HEADING,
  WRITE_CONFIRMATION_NOTE,
} from "../../src/skills";
import guideSrc from "../../src/skills/docs/guide.ts?raw";
import issueCreateSrc from "../../src/skills/docs/issue-create.ts?raw";
import issueInvestigateSrc from "../../src/skills/docs/issue-investigate.ts?raw";
import myWorkSrc from "../../src/skills/docs/my-work.ts?raw";
import extensionSrc from "../../src/skills/extension.ts?raw";
import indexSrc from "../../src/skills/index.ts?raw";
import noteSrc from "../../src/skills/note.ts?raw";
import typesSrc from "../../src/skills/types.ts?raw";

/** src/skills/ の全ファイル(足したらここにも足す。下のテストがファイル数で気づかせる)。 */
const SKILL_SOURCES: Record<string, string> = {
  "index.ts": indexSrc,
  "types.ts": typesSrc,
  "note.ts": noteSrc,
  "extension.ts": extensionSrc,
  "docs/guide.ts": guideSrc,
  "docs/my-work.ts": myWorkSrc,
  "docs/issue-investigate.ts": issueInvestigateSrc,
  "docs/issue-create.ts": issueCreateSrc,
};

const byName = new Map(ALL_TOOLS.map((t) => [t.name, t]));
const tool = (name: string): ToolDefinition => {
  const t = byName.get(name);
  if (!t) throw new Error(`ALL_TOOLS にないツール: ${name}`);
  return t;
};
const ALL_NAMES = new Set(ALL_TOOLS.map((t) => t.name));
const mentioned = (text: string) => new Set(text.match(/logbutler_[a-z0-9_]+/g) ?? []);
const listedOf = (name: string) => {
  const doc = SKILL_DOCS.find((d) => d.name === name);
  if (!doc) throw new Error(`スキルがない: ${name}`);
  return [...doc.requiredTools, ...doc.optionalTools];
};

/** 実際の接続と同じ手順で公開ツールの名前を作る(UPLOAD_BUCKET の有無 → toolsets / read_only)。 */
function exposedFor(query: string, opts: { bucket?: boolean } = {}): Set<string> {
  const tools =
    opts.bucket === false
      ? ALL_TOOLS.filter((t) => t.name !== issueAttachmentUploadPrepare.name)
      : ALL_TOOLS;
  const config = parseToolConfig(new URLSearchParams(query), tools);
  return new Set(selectTools(tools, config).map((t) => t.name));
}

describe("スキルの一覧(初期の 4 本。利用者の決定)", () => {
  it("guide・my-work・issue-investigate・issue-create の 4 本", () => {
    expect(SKILL_DOCS.map((d) => d.name)).toEqual([
      "guide",
      "my-work",
      "issue-investigate",
      "issue-create",
    ]);
  });

  it("必須・任意のツールのどちらにも、重複と ALL_TOOLS にない名前がない", () => {
    for (const doc of SKILL_DOCS) {
      const listed = [...doc.requiredTools, ...doc.optionalTools];
      expect(new Set(listed).size, doc.name).toBe(listed.length);
      for (const name of listed) expect(ALL_NAMES, `${doc.name}: ${name}`).toContain(name);
    }
  });

  it("必須のツール(これが 1 つでも欠けたら配らない)", () => {
    const required = Object.fromEntries(SKILL_DOCS.map((d) => [d.name, [...d.requiredTools]]));
    expect(required).toEqual({
      guide: [],
      "my-work": ["logbutler_my_tasks"],
      "issue-investigate": ["logbutler_issue_get"],
      "issue-create": ["logbutler_issue_create", "logbutler_meta_issue_types"],
    });
  });
});

describe("本文に出るツール名", () => {
  it.each(SKILL_DOCS.map((d) => [d.name, d] as const))(
    "%s: 本文のツール名はすべて ALL_TOOLS に実在する",
    (_name, doc) => {
      for (const name of mentioned(doc.body)) expect(ALL_NAMES, name).toContain(name);
    },
  );

  it.each(SKILL_DOCS.map((d) => [d.name, d] as const))(
    "%s: 本文のツール名は必須・任意の宣言と一致する(出し分けから漏れるツールを本文に書かない)",
    (_name, doc) => {
      expect([...mentioned(doc.body)].sort()).toEqual(
        [...doc.requiredTools, ...doc.optionalTools].sort(),
      );
    },
  );
});

describe("frontmatter", () => {
  it.each(SKILL_DOCS.map((d) => [d.name, d] as const))(
    "%s: SDK の規則(name はディレクトリ名と一致、description は 1〜1024 文字)を満たし、値がそのまま読める",
    async (name, doc) => {
      const markdown = renderSkillMarkdown(doc, ALL_NAMES);
      expect(markdown.startsWith("---\n")).toBe(true);
      const entry = await skillEntry(name, { "SKILL.md": markdown });
      expect(entry.uri).toBe(`skill://${name}/SKILL.md`);
      expect(entry.frontmatter.name).toBe(name);
      expect(entry.frontmatter.description).toBe(doc.description);
      expect(doc.description.length).toBeGreaterThan(0);
      expect(doc.description.length).toBeLessThanOrEqual(1024);
    },
  );

  it("description は日本語で、いつ使うかを書く", () => {
    for (const doc of SKILL_DOCS) {
      expect(doc.description, doc.name).toMatch(/[ぁ-んァ-ン一-龯]/);
      expect(doc.description, doc.name).toMatch(/使う/);
    }
  });
});

describe("書き込みツールと注釈(承認の文言の代わりに固定するもの)", () => {
  it("スキルが挙げる書き込みツール(ReadOnly 以外)の一覧", () => {
    const writes = Object.fromEntries(
      SKILL_DOCS.map((d) => [
        d.name,
        listedOf(d.name)
          .filter((n) => tool(n).category !== "ReadOnly")
          .sort(),
      ]),
    );
    expect(writes).toEqual({
      guide: [],
      "my-work": [],
      "issue-investigate": [],
      "issue-create": [
        "logbutler_issue_attachment_prepare",
        "logbutler_issue_attachment_upload",
        "logbutler_issue_create",
      ],
    });
  });

  it("挙げる書き込みツールは、すべて readOnlyHint: false の注釈を持つ", () => {
    for (const doc of SKILL_DOCS) {
      for (const name of listedOf(doc.name)) {
        const t = tool(name);
        if (t.category === "ReadOnly") {
          expect(t.annotations.readOnlyHint, name).toBe(true);
        } else {
          expect(t.annotations.readOnlyHint, name).toBe(false);
        }
      }
    }
  });

  it("初期の 4 本は Destructive のツールを必須にも任意にも挙げない(本文にも出さない)", () => {
    for (const doc of SKILL_DOCS) {
      for (const name of [...listedOf(doc.name), ...mentioned(doc.body)]) {
        const t = tool(name);
        expect(t.category, `${doc.name}: ${name}`).not.toBe("Destructive");
        expect(t.annotations.destructiveHint, `${doc.name}: ${name}`).not.toBe(true);
      }
    }
  });

  it("書き込みツールを挙げるスキルだけが、確認を注釈とクライアントに任せる旨の 1 文を 1 回だけ持つ", () => {
    expect(WRITE_CONFIRMATION_NOTE).toBe(
      "書き込みの前の確認は、ツールの注釈と MCP クライアントの確認の仕組みに任せる(このスキルでは別の確認を求めない)。",
    );
    for (const doc of SKILL_DOCS) {
      const writes = listedOf(doc.name).some((n) => tool(n).category !== "ReadOnly");
      const count = doc.body.split(WRITE_CONFIRMATION_NOTE).length - 1;
      expect(count, doc.name).toBe(writes ? 1 : 0);
    }
  });

  it("承認の文言を入れない(確認はツールの注釈とクライアントに任せる。利用者の決定)", () => {
    for (const doc of SKILL_DOCS) {
      expect(doc.body, doc.name).not.toMatch(/承認/);
      expect(doc.description, doc.name).not.toMatch(/承認/);
    }
  });

  it("ツール側の安全策を迂回させる文言を書かない", () => {
    const forbidden = [
      /confirm_issue_key/,
      /自動で?承認/,
      /確認(を|は)?(省|飛ば|スキップ)/,
      /確認なしで/,
      /dangerously|bypass|skip[- ]?confirm/i,
      /idempotency[_-]?key/i,
    ];
    for (const doc of SKILL_DOCS) {
      for (const re of forbidden) expect(doc.body, `${doc.name}: ${re}`).not.toMatch(re);
    }
  });

  it("logvalet の CLI の呼び出しを残さない(そのまま写さない)", () => {
    for (const doc of SKILL_DOCS) {
      expect(doc.body, doc.name).not.toMatch(/\blv |logvalet|--dry-run|-f md/);
    }
  });
});

describe("固定の文書(ADR 0019 と同じ型)", () => {
  it("src/skills/ は env・ToolContext・backlog・auth を import しない", () => {
    const files = Object.entries(SKILL_SOURCES);
    expect(files.length).toBe(8);
    for (const [path, src] of files) {
      expect(src, path).not.toMatch(/from\s+["'][^"']*\/env["']/);
      expect(src, path).not.toMatch(/import[^;]*\bToolContext\b/);
      expect(src, path).not.toMatch(/from\s+["'][^"']*\/(backlog|auth|uploads)\//);
      expect(src, path).not.toMatch(/cloudflare:/);
    }
  });
});

describe("出し分け(その要求で実際に公開されるツールで判定する)", () => {
  const names = (query: string, opts?: { bucket?: boolean }) =>
    selectSkills(exposedFor(query, opts)).map((s) => s.doc.name);
  const markdownOf = (query: string, skill: string, opts?: { bucket?: boolean }) =>
    selectSkills(exposedFor(query, opts)).find((s) => s.doc.name === skill)?.markdown ?? "";

  it("既定(全ツール)では 4 本とも出て、使えないツールの節は付かない", () => {
    const selected = selectSkills(exposedFor(""));
    expect(selected.map((s) => s.doc.name)).toEqual([
      "guide",
      "my-work",
      "issue-investigate",
      "issue-create",
    ]);
    for (const s of selected) expect(s.markdown, s.doc.name).not.toContain(UNAVAILABLE_HEADING);
  });

  it("read_only=true では書き込みの issue-create が出ない", () => {
    expect(names("read_only=true")).toEqual(["guide", "my-work", "issue-investigate"]);
  });

  it("toolsets=issue では必須が欠ける my-work(analysis)と issue-create(meta)が出ない", () => {
    expect(names("toolsets=issue")).toEqual(["guide", "issue-investigate"]);
  });

  it("toolsets=issue,meta なら issue-create が出る。欠けた任意のツールは使えない旨の節に並ぶ", () => {
    expect(names("toolsets=issue,meta")).toContain("issue-create");
    const md = markdownOf("toolsets=issue,meta", "issue-create");
    const section = md.slice(md.indexOf(UNAVAILABLE_HEADING));
    expect(section).toContain("`logbutler_project_conventions`");
    expect(section).toContain("`logbutler_project_users`");
    expect(section).not.toContain("`logbutler_issue_list`");
  });

  it("toolsets=wiki では guide だけ(必須の無い入口)", () => {
    expect(names("toolsets=wiki")).toEqual(["guide"]);
  });

  it("UPLOAD_BUCKET が無い Worker では prepare が使えない旨だけが付く(ALL_TOOLS で判定しない)", () => {
    const withBucket = markdownOf("", "issue-create");
    const without = markdownOf("", "issue-create", { bucket: false });
    expect(withBucket).not.toContain(UNAVAILABLE_HEADING);
    expect(without).toContain(UNAVAILABLE_HEADING);
    const section = without.slice(without.indexOf(UNAVAILABLE_HEADING));
    expect(section).toContain("`logbutler_issue_attachment_prepare`");
    expect(section.match(/`logbutler_[a-z0-9_]+`/g)).toEqual([
      "`logbutler_issue_attachment_prepare`",
    ]);
    // 節を除けば同じ文書
    expect(without.slice(0, without.indexOf(UNAVAILABLE_HEADING)).trimEnd()).toBe(
      withBucket.trimEnd(),
    );
  });
});
