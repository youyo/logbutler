/**
 * MCP で配るスキル 1 本の定義(ADR 0023)。本文は固定の Markdown で、env・ToolContext・backlog を import しない
 * (feedback と同じ型。ADR 0019)。どの利用者・どの Worker でも、公開ツールの差を除いて同じ文書になる。
 */
export interface SkillDoc {
  /** ディレクトリ名と frontmatter の name(小文字・数字・単一のハイフン)。URI は `skill://<name>/SKILL.md`。 */
  readonly name: string;
  /** frontmatter の description(日本語。何をするスキルで、いつ使うか)。 */
  readonly description: string;
  /** 1 つでも公開されていなければ、このスキルを配らない。 */
  readonly requiredTools: readonly string[];
  /** 公開されていなければ、本文の末尾の「使えないツール」の節に並べる。 */
  readonly optionalTools: readonly string[];
  /** frontmatter を除いた本文(Markdown)。出てくるツール名は requiredTools ∪ optionalTools と一致させる(unit で固定)。 */
  readonly body: string;
}
