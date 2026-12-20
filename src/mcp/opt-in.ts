/**
 * /mcp の URL クエリによる opt-in の解釈(ADR 0023)。opt-in の判定はこの 1 か所に閉じ込める
 * (Portal がクエリを保持しない(P3 が落ちる)と分かったとき、作り直す場所を小さくするため。cto の条件)。
 *
 * フラグは環境変数にせず、接続 URL のクエリで決める(ADR 0008)。既定は無効。
 * 不正な値・綴り違い・重複は QueryError(api-handler が 400 にする)。関係のないクエリは無視する。
 */
import { QueryError } from "../errors";

export interface OptIn {
  /** スキルの配信(MCP の Skills extension。ADR 0023)。`skills=true` のときだけ有効。 */
  skills: boolean;
}

const SKILLS_KEY = "skills";

/** 小文字にして `_` `-` と空白を除く(registry.ts の綴り違いの判定と同じ正規化)。 */
const squash = (key: string) => key.toLowerCase().replace(/[_\-\s]/g, "");

/**
 * `skill` `Skills` `skils` `enable_skills` のように、正規化すると `skil` を含む未知のキーは QueryError にする。
 * 無視すると、有効にしたつもりで黙って無効のまま接続してしまう。
 */
function rejectMisspelledKeys(params: URLSearchParams): void {
  for (const key of new Set(params.keys())) {
    if (key === SKILLS_KEY) continue;
    if (squash(key).includes("skil")) {
      throw new QueryError(`クエリのキー "${key}" は綴り違いの疑い。正しいキーは "${SKILLS_KEY}"`);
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
