/**
 * `/mcp` の URL クエリによる opt-in の解釈(ADR 0008 / 0022)。**opt-in の判定はこの 1 か所に閉じ込める**
 * (cto の条件。Portal がクエリを落とすと分かったとき〈manual-verification の P3〉に、クエリ以外の方法へ
 * 作り直す範囲を小さくするため)。呼び出し側は `parseOptIn` の結果だけを見て、クエリを直接読まない。
 *
 * 値は `true` / `false`(大文字小文字を問わない。空は false)。読めない値・重複・まぎらわしい綴り違いは
 * QueryError(api-handler が 400 `invalid_query` にする。typo で黙って無効のまま接続しないため)。
 * それ以外の関係のないクエリは無視する。
 */
import { QueryError } from "../errors";

export interface OptIn {
  /** MCP Events(`backlog.activity` / `backlog.notification`。ADR 0022)を宣言する。 */
  events: boolean;
}

/** opt-in のキー → OptIn の項目。キーを足すときは、ここに 1 行足す。 */
const OPT_IN_KEYS = { events: "events" } as const satisfies Record<keyof OptIn, string>;

/** 小文字にして `_` `-` 空白を除く(`Events` `event-s` を同じ綴りとして扱う)。 */
const squash = (key: string) => key.toLowerCase().replace(/[_\-\s]/g, "");

/** 綴り違いとみなす接頭辞(squash 後)。`event` `events_enabled` など。 */
const MISSPELLING_PREFIXES: Readonly<Record<string, string>> = { event: OPT_IN_KEYS.events };

function rejectMisspelledKeys(params: URLSearchParams): void {
  const exact = new Set<string>(Object.values(OPT_IN_KEYS));
  for (const key of new Set(params.keys())) {
    if (exact.has(key)) continue;
    const squashed = squash(key);
    for (const [prefix, intended] of Object.entries(MISSPELLING_PREFIXES)) {
      if (squashed.startsWith(prefix)) {
        throw new QueryError(`クエリのキー "${key}" は綴り違いの疑い。正しいキーは "${intended}"`);
      }
    }
  }
}

function parseFlag(params: URLSearchParams, key: string): boolean {
  const values = params.getAll(key);
  if (values.length > 1) throw new QueryError(`${key} は 1 回だけ指定できる(true か false)`);
  const value = (values[0] ?? "").trim().toLowerCase();
  if (value !== "" && value !== "true" && value !== "false") {
    throw new QueryError(`${key} は true か false: ${values[0]}`);
  }
  return value === "true";
}

export function parseOptIn(url: URL): OptIn {
  const params = url.searchParams;
  rejectMisspelledKeys(params);
  return { events: parseFlag(params, OPT_IN_KEYS.events) };
}
