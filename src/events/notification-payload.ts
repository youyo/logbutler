/**
 * `backlog.notification` の payload(許可リスト。ADR 0022 の 2026-12-21 の追記)。
 *
 * 出すもの: notification_id・reason・reason_name・project_key・issue_key・comment_id・sender_id・created・url。
 * issue を持たない reason(PR・ドキュメント・プロジェクト参加など)では、該当の項目を省く。
 * 出さないもの: description・summary・mailAddress・名前・本文(Backlog の応答には全部入っている)。
 * URL は信頼できるホストと、検証済みの課題キー・コメント ID からだけ組み立てる(形の未確認な PR・ドキュメントは組み立てない)。
 */
import { z } from "zod";
import { PROJECT_KEY_PATTERN } from "./activity-filter";
import { isoCreated } from "./activity-payload";

/** 公式の reason(Get Notification。7・8・16 は欠番)。 */
export const NOTIFICATION_REASONS: ReadonlyMap<number, string> = new Map([
  [1, "assigned_to_issue"],
  [2, "issue_commented"],
  [3, "issue_created"],
  [4, "issue_updated"],
  [5, "file_added"],
  [6, "project_user_added"],
  [9, "other"],
  [10, "assigned_to_pull_request"],
  [11, "pull_request_commented"],
  [12, "pull_request_added"],
  [13, "pull_request_updated"],
  [14, "document_commented"],
  [15, "document_comment_replied"],
  [17, "document_mentioned"],
]);

export const notificationReasonName = (reason: number): string =>
  NOTIFICATION_REASONS.get(reason) ?? `unknown_${reason}`;

export const notificationPayloadSchema = z.object({
  notification_id: z.number().int().describe("Backlog の通知 ID"),
  reason: z.number().int().describe("通知の理由(Backlog の reason)"),
  reason_name: z.string().describe("reason の名前(例: issue_commented。未知は unknown_<番号>)"),
  created: z.string().optional().describe("通知の日時(Backlog の値)"),
  project_key: z.string().optional().describe("プロジェクトキー"),
  issue_key: z.string().optional().describe("課題キー(課題の通知のとき)"),
  comment_id: z.number().int().optional().describe("コメント ID(コメントの通知のとき)"),
  sender_id: z.number().int().optional().describe("送り手の利用者 ID(名前は含めない)"),
  url: z.string().optional().describe("Backlog の URL(課題の通知のとき)"),
});
export type NotificationPayload = z.infer<typeof notificationPayloadSchema>;

export interface NotificationLike {
  id: number;
  reason?: unknown;
  created?: unknown;
  project?: unknown;
  issue?: unknown;
  comment?: unknown;
  sender?: unknown;
  /** Backlog の生の通知にはほかの項目(pullRequest・repository など)もある。payload には許可リストの項目だけを出す。 */
  [key: string]: unknown;
}

/** 課題キー(プロジェクトキーの許可リスト + `-` + 数字)。 */
const ISSUE_KEY = /^([A-Z0-9_]+)-(\d+)$/;

const positiveInt = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : undefined;
const field = (v: unknown, name: string): unknown =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)[name]
    : undefined;

/** `userHash` は space と利用者のハッシュ(cursor.ts の principalHash)。eventId の名前空間に使う。 */
export function toNotificationEvent(
  notification: NotificationLike,
  spaceHost: string,
  userHash: string,
): { eventId: string; timestamp?: string; data: NotificationPayload } {
  const reason =
    typeof notification.reason === "number" && Number.isSafeInteger(notification.reason)
      ? notification.reason
      : 0;
  const created = isoCreated(notification.created);
  const projectKey = field(notification.project, "projectKey");
  const issueKey = field(notification.issue, "issueKey");
  const commentId = positiveInt(field(notification.comment, "id"));
  const senderId = positiveInt(field(notification.sender, "id"));

  const data: NotificationPayload = {
    notification_id: notification.id,
    reason,
    reason_name: notificationReasonName(reason),
    ...(created === undefined ? {} : { created }),
  };
  if (typeof projectKey === "string" && PROJECT_KEY_PATTERN.test(projectKey)) {
    data.project_key = projectKey;
  }
  if (typeof issueKey === "string" && ISSUE_KEY.test(issueKey)) {
    data.issue_key = issueKey;
    if (commentId !== undefined) data.comment_id = commentId;
  }
  if (senderId !== undefined) data.sender_id = senderId;
  if (data.issue_key !== undefined) {
    const view = `https://${spaceHost}/view/${data.issue_key}`;
    data.url = data.comment_id === undefined ? view : `${view}#comment-${data.comment_id}`;
  }

  return {
    eventId: `${spaceHost}:notification:${userHash}:${notification.id}`,
    ...(created === undefined ? {} : { timestamp: new Date(created).toISOString() }),
    data,
  };
}
