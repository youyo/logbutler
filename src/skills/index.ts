/**
 * MCP の Skills extension(SEP-2640)で配るスキルの一覧と、要求ごとの出し分け(ADR 0023)。
 *
 * 判定には ALL_TOOLS ではなく、その要求で実際に公開されるツールの名前を使う
 * (toolsets・read_only・R2 の binding の有無で prepare が消えることを反映した一覧。cto の決裁 第 4 報)。
 * - 必須のツールが 1 つでも欠けたスキルは配らない
 * - 任意のツールが欠けていれば、本文の末尾に「この接続で使えないツール」の節を足す(本文そのものは変えない)
 *
 * ここは純粋な関数だけを置き、env・ToolContext・backlog を import しない(ADR 0019 と同じ型)。
 */
import { guide } from "./docs/guide";
import { issueCreate } from "./docs/issue-create";
import { issueInvestigate } from "./docs/issue-investigate";
import { myWork } from "./docs/my-work";
import type { SkillDoc } from "./types";

export { WRITE_CONFIRMATION_NOTE } from "./note";
export type { SkillDoc } from "./types";

/** 配るスキル(利用者の決定で初期は 4 本)。この順で skills/list に並ぶ。 */
export const SKILL_DOCS: readonly SkillDoc[] = [guide, myWork, issueInvestigate, issueCreate];

/** 任意のツールが欠けたときに本文の末尾に足す節の見出し。 */
export const UNAVAILABLE_HEADING = "## この接続で使えないツール";

/**
 * frontmatter つきの SKILL.md を作る。description は SDK の frontmatter 読み取り(YAML の一部)で
 * そのまま読めるよう、折り返しの block scalar(`>-`)の 1 行にする(plain の値は `: ` を含められないため)。
 */
export function renderSkillMarkdown(doc: SkillDoc, exposed: ReadonlySet<string>): string {
  const frontmatter = `---\nname: ${doc.name}\ndescription: >-\n  ${doc.description}\n---\n`;
  const missing = doc.optionalTools.filter((name) => !exposed.has(name));
  const unavailable =
    missing.length === 0
      ? ""
      : `\n${UNAVAILABLE_HEADING}\n\n次のツールは、この接続の設定(toolsets・read_only など)で公開されていない。これらを使う手順は飛ばし、必要なら公開されていないことを利用者に伝える。\n\n${missing.map((name) => `- \`${name}\``).join("\n")}\n`;
  return `${frontmatter}\n${doc.body.trimEnd()}\n${unavailable}`;
}

export interface SelectedSkill {
  readonly doc: SkillDoc;
  /** この要求で配る SKILL.md の全文。 */
  readonly markdown: string;
}

/** その要求で公開されるツールの名前から、配るスキルと本文を決める。 */
export function selectSkills(exposed: ReadonlySet<string>): SelectedSkill[] {
  return SKILL_DOCS.filter((doc) => doc.requiredTools.every((name) => exposed.has(name))).map(
    (doc) => ({ doc, markdown: renderSkillMarkdown(doc, exposed) }),
  );
}
