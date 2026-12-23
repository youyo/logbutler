/**
 * `backlog.activity` の payload(許可リスト。ADR 0022)。生の content は出さない。
 *
 * 出すもの: activity_id・type・type_name・category・project_key・created・created_user_id と、
 * 参照(issue_key・wiki_id・repository_name・pull_request_number)・Backlog の URL。
 * 出さないもの: 件名・コメント・説明・利用者名・メールアドレス・生の content。
 *
 * content の形は公式に例が type 2 しかない(未検証の前提 6)。値は型と形を検証してから使い、合わなければ省く
 * (省いても落ちない)。URL は信頼できるホスト(env の BACKLOG_SPACE_HOST)と、検証済みの ID と、既知の型からだけ組み立てる。
 * プロジェクトキーは Backlog の /projects/:key の応答を PROJECT_KEY_PATTERN で検証したもの。
 */
import { z } from "zod";
import { activityTypeName } from "../analysis/activity-types";
import { ACTIVITY_CATEGORIES, activityCategory, PROJECT_KEY_PATTERN } from "./activity-filter";

/** payload のスキーマ。合わないイベントは SDK が黙って捨てるので、マッパーの出力は必ずこれに合わせる(unit で固定)。 */
export const activityPayloadSchema = z.object({
  activity_id: z.number().int().describe("Backlog のアクティビティ ID"),
  type: z.number().int().describe("Backlog の activity type"),
  type_name: z.string().describe("type の名前(例: issue_updated。未知は unknown_<番号>)"),
  category: z.enum([...ACTIVITY_CATEGORIES, "other"]).describe("type のカテゴリ"),
  project_key: z
    .string()
    .optional()
    .describe(
      "プロジェクトキー(プロジェクトを持たないアクティビティでは省く。scope=space のプロジェクトグループなど)",
    ),
  created: z.string().optional().describe("発生日時(Backlog の値)"),
  created_user_id: z.number().int().optional().describe("操作した利用者の ID(名前は含めない)"),
  issue_key: z.string().optional().describe("課題キー(課題の活動のとき)"),
  wiki_id: z.number().int().optional().describe("Wiki の ID(Wiki の活動のとき)"),
  repository_name: z.string().optional().describe("Git リポジトリ名(Git・PR の活動のとき)"),
  pull_request_number: z.number().int().optional().describe("PR の番号(PR の活動のとき)"),
  url: z.string().optional().describe("Backlog の URL"),
});
export type ActivityPayload = z.infer<typeof activityPayloadSchema>;

export interface ActivityLike {
  id: number;
  type: number;
  created?: string | null;
  createdUser?: { id?: unknown } | null;
  content?: unknown;
  /** scope=space の応答で、アクティビティが属するプロジェクト(id・projectKey を検証してから使う)。 */
  project?: unknown;
}

export interface ResolvedProject {
  id: number;
  key: string;
}

/** Backlog の日時(ISO 8601)とみなす形。これ以外は出さない。 */
const ISO_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/;
/** Git リポジトリ名として URL に入れてよい形。 */
const REPOSITORY_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

const positiveInt = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : undefined;
const record = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

export function isoCreated(created: unknown): string | undefined {
  return typeof created === "string" &&
    ISO_DATETIME.test(created) &&
    !Number.isNaN(Date.parse(created))
    ? created
    : undefined;
}

/** scope=space のアクティビティから、属するプロジェクト(id と key)を検証して取り出す。無い・不正なら undefined。 */
export function activityProject(activity: ActivityLike): ResolvedProject | undefined {
  const project = record(activity.project);
  const id = positiveInt(project?.id);
  const key = project?.projectKey;
  if (id === undefined || typeof key !== "string" || !PROJECT_KEY_PATTERN.test(key)) {
    return undefined;
  }
  return { id, key };
}

/**
 * プロジェクトを持たない正当な種類(プロジェクトグループの追加・削除)。scope=space で project が無くても
 * `<space>:activity:space:<id>` で配る。これ以外の種類で project が欠けている・壊れているものは配らない。
 * 実データで project が付かないかは未検証(manual-verification V28)。付いていて正しければプロジェクトの eventId にする。
 */
export const PROJECTLESS_ACTIVITY_TYPES: ReadonlySet<number> = new Set([25, 26]);

/**
 * scope=space の取得結果を配る形にする。種類の絞り込み(allowed が null なら全種類)のあと、
 * project を検証できたものはプロジェクトの eventId(scope=project と同じ)、表にある種類で project が無いものは
 * space の eventId、それ以外は配らずに invalidProject に数える(呼び出し側が truncated を付けて件数だけを記録する)。
 */
export function spaceActivityEvents(
  items: readonly ActivityLike[],
  allowed: ReadonlySet<number> | null,
  spaceHost: string,
): { events: ReturnType<typeof toActivityEvent>[]; invalidProject: number } {
  const events: ReturnType<typeof toActivityEvent>[] = [];
  let invalidProject = 0;
  for (const activity of items) {
    if (allowed !== null && !allowed.has(activity.type)) continue;
    const project = activityProject(activity);
    if (project !== undefined) {
      events.push(toActivityEvent(activity, project, spaceHost));
    } else if (
      PROJECTLESS_ACTIVITY_TYPES.has(activity.type) &&
      (activity.project === undefined || activity.project === null)
    ) {
      events.push(toActivityEvent(activity, undefined, spaceHost));
    } else {
      invalidProject += 1;
    }
  }
  return { events, invalidProject };
}

/**
 * eventId: プロジェクトのあるものは `<space>:activity:<project id>:<activity id>`、
 * 無いもの(scope=space のプロジェクトグループなど)は `<space>:activity:space:<activity id>`。
 * プロジェクトが無いときは project_key・課題キー・URL を組み立てない。
 */
export function toActivityEvent(
  activity: ActivityLike,
  project: ResolvedProject | undefined,
  spaceHost: string,
): { eventId: string; timestamp?: string; data: ActivityPayload } {
  const category = activityCategory(activity.type);
  const content = record(activity.content);
  const base = `https://${spaceHost}`;
  const created = isoCreated(activity.created);
  const createdUserId = positiveInt(record(activity.createdUser)?.id);

  const data: ActivityPayload = {
    activity_id: activity.id,
    type: activity.type,
    type_name: activityTypeName(activity.type),
    category,
    ...(project === undefined ? {} : { project_key: project.key }),
    ...(created === undefined ? {} : { created }),
    ...(createdUserId === undefined ? {} : { created_user_id: createdUserId }),
  };
  const timestamp = created === undefined ? {} : { timestamp: new Date(created).toISOString() };
  if (project === undefined) {
    return { eventId: `${spaceHost}:activity:space:${activity.id}`, ...timestamp, data };
  }

  let url = `${base}/projects/${project.key}`;
  if (category === "issue") {
    const keyId = positiveInt(content?.key_id);
    if (keyId !== undefined) {
      data.issue_key = `${project.key}-${keyId}`;
      url = `${base}/view/${data.issue_key}`;
    }
  } else if (category === "wiki") {
    const wikiId = positiveInt(content?.id);
    if (wikiId !== undefined) {
      data.wiki_id = wikiId;
      url = `${base}/alias/wiki/${wikiId}`;
    }
  } else if (category === "git" || category === "pull_request") {
    const name = record(content?.repository)?.name;
    if (typeof name === "string" && REPOSITORY_NAME.test(name)) {
      data.repository_name = name;
      url = `${base}/git/${project.key}/${name}`;
      const number = category === "pull_request" ? positiveInt(content?.number) : undefined;
      if (number !== undefined) {
        data.pull_request_number = number;
        url = `${url}/pullRequests/${number}`;
      }
    }
  }
  data.url = url;

  return {
    eventId: `${spaceHost}:activity:${project.id}:${activity.id}`,
    ...(created === undefined ? {} : { timestamp: new Date(created).toISOString() }),
    data,
  };
}
