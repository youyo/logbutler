/**
 * /mcp の URL クエリによる opt-in の解釈(ADR 0023)。opt-in の判定はこの 1 か所に閉じ込める
 * (Portal がクエリを保持しない(P3 が落ちる)と分かったとき、作り直す場所を小さくするため。cto の条件)。
 *
 * フラグは環境変数にせず、接続 URL のクエリで決める(ADR 0008)。既定は無効。
 * 不正な値・決めた綴りの表記ゆれ・重複は QueryError(api-handler が 400 にする)。関係のないクエリは無視する。
 */
import { QueryError } from "../errors";

export interface OptIn {
  /** スキルの配信(MCP の Skills extension。ADR 0023)。`skills=true` のときだけ有効。 */
  skills: boolean;
}

const SKILLS_KEY = "skills";

/** 小文字にして `_` `-` と空白を除く(registry.ts の綴り違いの判定と同じ正規化)。 */
const squash = (key: string) => key.toLowerCase().replace(/[_\-\s]/g, "");

/** 決めた綴り(正規化後)。`skill` `skills` の表記ゆれ(`SKILLS` `skill_s` `skill-s` など)だけを綴り違いとみなす。 */
const SKILLS_SPELLINGS = new Set(["skill", "skills"]);

/** `skills` そのものではなく、正規化すると決めた綴りに一致するキー。無関係のキー(`enable_skills` `skillset` など)は含めない。 */
const isSkillsMisspelling = (key: string): boolean =>
  key !== SKILLS_KEY && SKILLS_SPELLINGS.has(squash(key));

/**
 * 決めた綴りの表記ゆれ(`skill` `Skills` `SKILLS` `skill_s`)は QueryError にする。
 * 無視すると、有効にしたつもりで黙って無効のまま接続してしまう。関係のないキーは無視する。
 */
function rejectMisspelledKeys(params: URLSearchParams): void {
  for (const key of new Set(params.keys())) {
    if (isSkillsMisspelling(key)) {
      throw new QueryError(`クエリのキー "${key}" は綴り違い。正しいキーは "${SKILLS_KEY}"`);
    }
  }
}

/** `true` / `false` / 空(= false)。大文字と前後の空白は許す(read_only と同じ)。2 回以上の指定は QueryError。 */
function parseBoolean(params: URLSearchParams, key: string): boolean {
  const values = params.getAll(key);
  if (values.length > 1) {
    throw new QueryError(`${key} は 1 回だけ指定できる(true か false)`);
  }
  const v = (values[0] ?? "").trim().toLowerCase();
  if (v !== "" && v !== "true" && v !== "false") {
    throw new QueryError(`${key} は true か false: ${values[0]}`);
  }
  return v === "true";
}

export function parseOptIn(url: URL): OptIn {
  const params = url.searchParams;
  rejectMisspelledKeys(params);
  return { skills: parseBoolean(params, SKILLS_KEY) };
}
