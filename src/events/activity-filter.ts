/**
 * `backlog.activity` の arguments(ADR 0022、cto 決裁 第 2〜4 報)。
 *
 * - `scope`: 必須。今回は `project` だけ(`space` は段 3b の別 PR。ここでは argument_error)
 * - `project_keys`: 必須、最大 5(重複を除く前の要素の数)。大文字にして重複を除く
 * - `categories`: 9 種。`other` は payload のラベルだけで、選べない
 * - `activity_type_ids`: 公式の type(1〜26・34〜51)だけ。未知の type は Backlog 側で絞れないので選べない
 * - 絞り込みは AND。空の配列と、積が空になる指定は argument_error(全件の意味にしない)
 *
 * 型の誤り(文字列でない等)は inputSchema(zod)で SDK が弾く。ここは意味の検証と正規化だけを持つ。
 * 正規化した値は cursor に束縛する(cursor.ts)。
 */

export const ACTIVITY_CATEGORIES = [
  "issue",
  "wiki",
  "file",
  "git",
  "pull_request",
  "project_member",
  "milestone",
  "document",
  "status",
] as const;
export type ActivityCategory = (typeof ACTIVITY_CATEGORIES)[number];
export type ActivityCategoryLabel = ActivityCategory | "other";

/** 公式の type → カテゴリ(Backlog の Get Recent Updates。27〜33 は欠番)。17(Comment Notification Added)は other。 */
const CATEGORY_OF: ReadonlyMap<number, ActivityCategoryLabel> = new Map([
  ...([1, 2, 3, 4, 14, 35, 47, 50, 51] as const).map((t) => [t, "issue"] as const),
  ...([5, 6, 7] as const).map((t) => [t, "wiki"] as const),
  ...([8, 9, 10] as const).map((t) => [t, "file"] as const),
  ...([11, 12, 13] as const).map((t) => [t, "git"] as const),
  ...([18, 19, 20, 21] as const).map((t) => [t, "pull_request"] as const),
  ...([15, 16, 25, 26] as const).map((t) => [t, "project_member"] as const),
  ...([22, 23, 24] as const).map((t) => [t, "milestone"] as const),
  [34, "status"] as const,
  ...([36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 48, 49] as const).map(
    (t) => [t, "document"] as const,
  ),
  [17, "other"] as const,
]);

export const OFFICIAL_ACTIVITY_TYPE_IDS: readonly number[] = [...CATEGORY_OF.keys()].sort(
  (a, b) => a - b,
);

export const activityCategory = (type: number): ActivityCategoryLabel =>
  CATEGORY_OF.get(type) ?? "other";

/** 購読できるプロジェクトの数の上限(project の activities は 1 回 1 プロジェクト)。 */
export const MAX_PROJECT_KEYS = 5;

/**
 * Backlog のプロジェクトキーの形。公式(Add Project の projectKey)は「英大文字(A-Z)・数字(0-9)・`_`」で、
 * 先頭の文字の制限は書かれていない(`2026_DEV` などもありうる。Carbon の指摘 2)。
 * 文字の許可リストは保つ(キーはエスケープせずに URL と eventId に入るため。cto 第 5 報の追補)。
 */
export const PROJECT_KEY_PATTERN = /^[A-Z0-9_]+$/;

/** arguments の意味の誤り。拡張は EventsError("invalidParams") に読み替える(argument_error 相当)。 */
export class EventArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EventArgumentError";
  }
}

export interface ActivityArgsInput {
  scope: string;
  /** scope=project のときは必須、scope=space のときは指定しない。 */
  project_keys?: readonly string[];
  categories?: readonly string[];
  activity_type_ids?: readonly number[];
}

export interface NormalizedActivityArgs {
  /** project: 指定したプロジェクト(project_keys)。space: スペース全体(段 3b。参加していないプロジェクトの内容が届かないかは未検証)。 */
  scope: "project" | "space";
  /** scope=space では null。 */
  project_keys: string[] | null;
  categories: ActivityCategory[] | null;
  activity_type_ids: number[] | null;
  /** Backlog に渡す activityTypeId[](積)。null は絞り込みなし。 */
  type_ids: number[] | null;
}

const sortedUnique = <T>(values: readonly T[], compare?: (a: T, b: T) => number): T[] =>
  [...new Set(values)].sort(compare);

export function normalizeActivityArgs(input: ActivityArgsInput): NormalizedActivityArgs {
  let keys: string[] | null;
  if (input.scope === "space") {
    if (input.project_keys !== undefined) {
      throw new EventArgumentError(
        'scope "space" では project_keys を指定しない(スペース全体を見る)',
      );
    }
    keys = null;
  } else if (input.scope === "project") {
    if (input.project_keys === undefined) {
      throw new EventArgumentError('scope "project" では project_keys を指定する(1〜5 個)');
    }
    keys = sortedUnique(input.project_keys.map((k) => k.trim().toUpperCase()));
    if (keys.length === 0) throw new EventArgumentError("project_keys は 1 個以上指定する");
    if (keys.length > MAX_PROJECT_KEYS) {
      throw new EventArgumentError(`project_keys は最大 ${MAX_PROJECT_KEYS} 個`);
    }
    const badKey = keys.find((k) => !PROJECT_KEY_PATTERN.test(k));
    if (badKey !== undefined) throw new EventArgumentError(`project_keys の形が不正: ${badKey}`);
  } else {
    throw new EventArgumentError('scope は "project" か "space"');
  }

  let categories: ActivityCategory[] | null = null;
  if (input.categories !== undefined) {
    if (input.categories.length === 0) {
      throw new EventArgumentError("categories に空の配列は指定できない(全件なら省略する)");
    }
    const known = new Set<string>(ACTIVITY_CATEGORIES);
    const unknown = input.categories.filter((c) => !known.has(c));
    if (unknown.length > 0) {
      throw new EventArgumentError(`categories に未知の値がある: ${unknown.join(", ")}`);
    }
    categories = sortedUnique(input.categories as ActivityCategory[]);
  }

  let typeIds: number[] | null = null;
  if (input.activity_type_ids !== undefined) {
    if (input.activity_type_ids.length === 0) {
      throw new EventArgumentError("activity_type_ids に空の配列は指定できない(全件なら省略する)");
    }
    const unknown = input.activity_type_ids.filter((t) => !CATEGORY_OF.has(t));
    if (unknown.length > 0) {
      throw new EventArgumentError(
        `activity_type_ids に Backlog の公式にない type がある: ${unknown.join(", ")}`,
      );
    }
    typeIds = sortedUnique(input.activity_type_ids, (a, b) => a - b);
  }

  let effective: number[] | null = null;
  if (categories !== null || typeIds !== null) {
    const byCategory =
      categories === null
        ? null
        : OFFICIAL_ACTIVITY_TYPE_IDS.filter((t) =>
            (categories as readonly string[]).includes(activityCategory(t)),
          );
    effective = (byCategory ?? typeIds ?? []).filter(
      (t) => typeIds === null || typeIds.includes(t),
    );
    if (effective.length === 0) {
      throw new EventArgumentError(
        "categories と activity_type_ids の積が空(どちらにも当てはまる type が無い)",
      );
    }
  }

  return {
    scope: input.scope,
    project_keys: keys,
    categories,
    activity_type_ids: typeIds,
    type_ids: effective,
  };
}
