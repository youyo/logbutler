import { describe, expect, it } from "vitest";
import {
  NOTIFICATION_REASONS,
  notificationPayloadSchema,
  notificationReasonName,
  toNotificationEvent,
} from "../../src/events/notification-payload";

const HOST = "example.backlog.com";
const USER = "u0123456789abcdef";

describe("通知の reason 表(公式の 14 種)", () => {
  it("名前を固定する", () => {
    expect(Object.fromEntries(NOTIFICATION_REASONS)).toEqual({
      1: "assigned_to_issue",
      2: "issue_commented",
      3: "issue_created",
      4: "issue_updated",
      5: "file_added",
      6: "project_user_added",
      9: "other",
      10: "assigned_to_pull_request",
      11: "pull_request_commented",
      12: "pull_request_added",
      13: "pull_request_updated",
      14: "document_commented",
      15: "document_comment_replied",
      17: "document_mentioned",
    });
  });

  it("未知の値は unknown_N", () => {
    expect(notificationReasonName(7)).toBe("unknown_7");
    expect(notificationReasonName(99)).toBe("unknown_99");
  });
});

describe("toNotificationEvent(payload の許可リスト)", () => {
  const full = {
    id: 1001,
    alreadyRead: false,
    reason: 2,
    resourceAlreadyRead: false,
    created: "2026-12-20T05:06:07Z",
    project: { id: 10, projectKey: "PROJ", name: "SECRET PROJECT" },
    issue: {
      id: 20,
      issueKey: "PROJ-12",
      summary: "SECRET SUMMARY",
      description: "SECRET DESCRIPTION",
      assignee: { id: 3, name: "SECRET NAME", mailAddress: "secret@example.com" },
    },
    comment: { id: 30, content: "SECRET COMMENT" },
    sender: { id: 5, userId: "bob", name: "SECRET SENDER", mailAddress: "bob@example.com" },
  };

  it("数字・_ で始まるプロジェクトキー(2026_DEV)でも、project_key・issue_key・comment_id・URL を出す(Carbon の指摘 2)", () => {
    const ev = toNotificationEvent(
      {
        ...full,
        project: { id: 12, projectKey: "2026_DEV" },
        issue: { id: 21, issueKey: "2026_DEV-7" },
      },
      HOST,
      USER,
    );
    expect(ev.data).toMatchObject({
      project_key: "2026_DEV",
      issue_key: "2026_DEV-7",
      comment_id: 30,
      url: "https://example.backlog.com/view/2026_DEV-7#comment-30",
    });
  });

  it.each(["PR/OJ-1", "PROJ-1?x", "PR.OJ-1", "proj-1", "PROJ-1#c", "PROJ-x", "-1"])(
    "課題キー %j は許可リストの外なので出さない",
    (issueKey) => {
      const ev = toNotificationEvent({ ...full, issue: { id: 21, issueKey } }, HOST, USER);
      expect(ev.data.issue_key).toBeUndefined();
      expect(JSON.stringify(ev)).not.toContain(`"${issueKey}"`);
    },
  );

  it("課題のコメント: 許可した項目と、コメントへの URL。本文・名前・メールは出さない", () => {
    const ev = toNotificationEvent(full, HOST, USER);
    expect(ev).toEqual({
      eventId: `example.backlog.com:notification:${USER}:1001`,
      timestamp: "2026-12-20T05:06:07.000Z",
      data: {
        notification_id: 1001,
        reason: 2,
        reason_name: "issue_commented",
        created: "2026-12-20T05:06:07Z",
        project_key: "PROJ",
        issue_key: "PROJ-12",
        comment_id: 30,
        sender_id: 5,
        url: "https://example.backlog.com/view/PROJ-12#comment-30",
      },
    });
    expect(JSON.stringify(ev)).not.toMatch(/SECRET|mail|bob/);
  });

  it("issue を持たない reason(PR・ドキュメント・プロジェクト参加)は項目を省く。URL も組み立てない", () => {
    for (const reason of [6, 10, 11, 12, 13, 14, 15, 17]) {
      const ev = toNotificationEvent(
        {
          id: 2000 + reason,
          reason,
          created: "2026-12-20T05:06:07Z",
          project: { projectKey: "PROJ" },
          issue: null,
          comment: null,
          sender: { id: 5 },
          pullRequest: { number: 3, summary: "SECRET" },
          repository: { name: "repo" },
        },
        HOST,
        USER,
      );
      expect(ev.data).toEqual({
        notification_id: 2000 + reason,
        reason,
        reason_name: notificationReasonName(reason),
        created: "2026-12-20T05:06:07Z",
        project_key: "PROJ",
        sender_id: 5,
      });
    }
  });

  it("検証に通らない値は出さない(課題キーの注入・負の ID・壊れた日時)", () => {
    const ev = toNotificationEvent(
      {
        id: 3,
        reason: 1,
        created: "not a date",
        project: { projectKey: "proj/../x" },
        issue: { issueKey: "PROJ-1/../../evil" },
        comment: { id: -1 },
        sender: { id: "5" },
      },
      HOST,
      USER,
    );
    expect(ev.data).toEqual({ notification_id: 3, reason: 1, reason_name: "assigned_to_issue" });
    expect(ev.timestamp).toBeUndefined();
  });

  it("全 reason と null だらけの fixture の出力が payloadSchema を通る", () => {
    const shapes: Record<string, unknown>[] = [
      {},
      { project: null, issue: null, comment: null, sender: null },
      { project: {}, issue: {}, comment: {}, sender: {} },
      full,
    ];
    for (const reason of [...NOTIFICATION_REASONS.keys(), 7, 8, 16, 99]) {
      for (const shape of shapes) {
        const ev = toNotificationEvent({ ...shape, id: 1, reason } as never, HOST, USER);
        expect(notificationPayloadSchema.safeParse(ev.data).success, `reason ${reason}`).toBe(true);
      }
    }
  });
});
