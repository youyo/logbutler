/**
 * `/mcp` の URL クエリによる opt-in の機能(`events` / `skills`)の解釈(ADR 0008 / 0022 / 0023)。
 * **有効・無効の判定はこの 1 か所に閉じ込める**(cto の条件。Portal がクエリを落とすと分かったとき
 * 〈manual-verification の P3〉に、クエリ以外の方法へ作り直す範囲を小さくするため)。呼び出し側は
 * `parseOptIn` の結果だけを見て、クエリを直接読まない。
 *
 * 値は `true` / `false`(大文字小文字を問わない)。省略と空は `DEFAULTS`(どちらの機能も有効)で、`false` を
 * 指定した機能だけが無効になる。読めない値・重複・まぎらわしい綴り違いは QueryError(api-handler が
 * 400 `invalid_query` にする。typo で無効にしたつもりのまま、有効で接続しないため)。
 * それ以外の関係のないクエリは無視する。
 */
import { QueryError } from "../errors";

export interface OptIn {
  /** MCP Events(`backlog.activity` / `backlog.notification`。ADR 0022)を宣言する。 */
  events: boolean;
  /** スキルの配信(MCP の Skills extension。ADR 0023)。 */
  skills: boolean;
}

/** opt-in のキー → OptIn の項目。キーを足すときは、ここと MISSPELLINGS に足す。 */
const OPT_IN_KEYS = { events: "events", skills: "skills" } as const satisfies Record<
  keyof OptIn,
  string
>;

/** 省略・空のときの値。機能ごとに持ち、1 行を false にすればその機能だけ指定制(`=true`)に戻る。 */
const DEFAULTS: Readonly<OptIn> = {
  events: true,
  skills: true,
};

/** 小文字にして `_` `-` 空白を除く(registry.ts の toolsets / read_only の綴り違いの判定と同じ正規化)。 */
const squash = (key: string) => key.toLowerCase().replace(/[_\-\s]/g, "");

/**
 * 綴り違いとみなす綴り(squash 後) → 正しいキー。決めた綴りとの一致だけを見る(cto 決裁 第 5 報)。
 * Map にするのは、`constructor` のような組み込みの名前のキーを綴り違いと取り違えないため。
 * `event` `skill` で始まるだけのキー(`events_enabled` `eventsource` `skillset` など)は、関係のないクエリとして無視する(ADR 0008)。
 */
const MISSPELLINGS: ReadonlyMap<string, string> = new Map([
  ["event", OPT_IN_KEYS.events],
  ["events", OPT_IN_KEYS.events],
  ["skill", OPT_IN_KEYS.skills],
  ["skills", OPT_IN_KEYS.skills],
]);

/** `key` が opt-in のキーの綴り違いなら正しいキーを返す。正しいキーそのもの・関係のないキーは undefined。 */
export function misspelledOptInKey(key: string): string | undefined {
  if ((Object.values(OPT_IN_KEYS) as string[]).includes(key)) return undefined;
  return MISSPELLINGS.get(squash(key));
}

function rejectMisspelledKeys(params: URLSearchParams): void {
  for (const key of new Set(params.keys())) {
    const intended = misspelledOptInKey(key);
    if (intended !== undefined) {
      throw new QueryError(`クエリのキー "${key}" は綴り違い。正しいキーは "${intended}"`);
    }
  }
}

function parseFlag(params: URLSearchParams, key: string, fallback: boolean): boolean {
  const values = params.getAll(key);
  if (values.length > 1) throw new QueryError(`${key} は 1 回だけ指定できる(true か false)`);
  const value = (values[0] ?? "").trim().toLowerCase();
  if (value !== "" && value !== "true" && value !== "false") {
    throw new QueryError(`${key} は true か false: ${values[0]}`);
  }
  return value === "" ? fallback : value === "true";
}

export function parseOptIn(url: URL): OptIn {
  const params = url.searchParams;
  rejectMisspelledKeys(params);
  return {
    events: parseFlag(params, OPT_IN_KEYS.events, DEFAULTS.events),
    skills: parseFlag(params, OPT_IN_KEYS.skills, DEFAULTS.skills),
  };
}
