/**
 * Events の cursor(ADR 0022)。署名しない(改ざんされても、引けるのは本人のトークンで見える範囲だけ)。
 *
 * 中身は base64url の JSON `{ v, n, a, u, p }`:
 * - v: 版、n: イベント名、a: 正規化した arguments、u: space と backlogUserId のハッシュ、
 * - p: 取得元ごとの位置(activity はプロジェクト ID → 最後に評価したアクティビティ ID、notification は通知 ID)
 *
 * 版・イベント名・arguments・利用者が一致しない cursor と、壊れた値は CursorError にする(拡張が Backlog を呼ぶ前に
 * invalidParams で拒否する。黙って「今から」に戻さない)。cursor の中身はログに出さない。
 */

export const CURSOR_VERSION = 1;
/** これより長い cursor は読まない(正規の cursor は 1 KiB に届かない)。 */
export const MAX_CURSOR_LENGTH = 4096;

export class CursorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CursorError";
  }
}

export interface CursorBinding {
  name: string;
  /** 正規化した arguments(JSON にできる値)。 */
  args: unknown;
  /** principalHash の値。 */
  principal: string;
}

export type Positions = Record<string, number>;

/** キーを並べた JSON(arguments の比較用)。 */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function toBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(text: string): string {
  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  return new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
}

export function encodeCursor(binding: CursorBinding, positions: Positions): string {
  return toBase64Url(
    JSON.stringify({
      v: CURSOR_VERSION,
      n: binding.name,
      a: binding.args,
      u: binding.principal,
      p: positions,
    }),
  );
}

const isPosition = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

export function decodeCursor(cursor: string, binding: CursorBinding): Positions {
  if (cursor.length > MAX_CURSOR_LENGTH) throw new CursorError("cursor が長すぎる");
  let parsed: unknown;
  try {
    parsed = JSON.parse(fromBase64Url(cursor));
  } catch {
    throw new CursorError("cursor を読めない");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new CursorError("cursor を読めない");
  }
  const c = parsed as Record<string, unknown>;
  if (c.v !== CURSOR_VERSION) throw new CursorError("cursor の版が違う");
  if (c.n !== binding.name) throw new CursorError("cursor のイベント名が違う");
  if (c.u !== binding.principal) throw new CursorError("cursor の利用者が違う");
  if (canonical(c.a) !== canonical(binding.args))
    throw new CursorError("cursor の arguments が違う");
  const p = c.p;
  if (typeof p !== "object" || p === null || Array.isArray(p)) {
    throw new CursorError("cursor の位置を読めない");
  }
  // 継承したキー(toString など)を位置と取り違えないよう、プロトタイプを持たない。__proto__ は拒否する。
  const positions = Object.create(null) as Positions;
  for (const [key, value] of Object.entries(p as Record<string, unknown>)) {
    if (key === "__proto__" || !isPosition(value)) throw new CursorError("cursor の位置を読めない");
    positions[key] = value;
  }
  return positions;
}

/**
 * 位置のキーが、決めたキーの集合とちょうど一致するか(要素ごとに比べる。並びは問わない)。
 * join(",") の比較だと `{"10,11": n}` が `["10", "11"]` と一致してしまう(Carbon の指摘 1)。
 */
export function hasExactPositionKeys(positions: Positions, keys: readonly string[]): boolean {
  const actual = Object.keys(positions).sort();
  const expected = [...keys].sort();
  return (
    actual.length === expected.length &&
    expected.every((key, i) => actual[i] === key && Object.hasOwn(positions, key))
  );
}

/** space のホストと Backlog の利用者 ID の SHA-256(先頭 128 bit の 16 進)。値そのものは cursor にもログにも出さない。 */
export async function principalHash(spaceHost: string, backlogUserId: number): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`logbutler-events\n${spaceHost}\n${backlogUserId}`),
  );
  return [...new Uint8Array(digest).slice(0, 16)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}
