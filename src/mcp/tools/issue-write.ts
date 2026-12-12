/** 課題の書き込み系ツール（作成・更新・コメント・関連課題・添付）。 */
import { z } from "zod";
import { BacklogApiError, type BacklogClient } from "../../backlog/client";
import { resolveEngagement } from "../../conventions/engagement";
import { ArgumentError } from "../../errors";
import { attachUploadedFile } from "../../uploads/attach";
import {
  asUploadError,
  createUploadTicket,
  MAX_URL_UPLOAD_BYTES,
  uploadUrl,
} from "../../uploads/store";
import {
  nonEmpty,
  optInt,
  optStr,
  parseCsvInts,
  parseDate,
  positiveOrUndefined,
  reqInt,
  reqStr,
  requireId,
  resolveProjectId,
  seg,
} from "../args";
import { defineTool } from "../registry";

// --- issue_create / issue_update 共通 ---

/** CSV・日付の引数。Backlog を呼ぶ前に、すべて検証する。 */
function parseListsAndDates(a: {
  category_ids?: string;
  version_ids?: string;
  milestone_ids?: string;
  notified_user_ids?: string;
  due_date?: string;
  start_date?: string;
}) {
  return {
    categoryIds: parseCsvInts("category_ids", a.category_ids),
    versionIds: parseCsvInts("version_ids", a.version_ids),
    milestoneIds: parseCsvInts("milestone_ids", a.milestone_ids),
    notifiedUserIds: parseCsvInts("notified_user_ids", a.notified_user_ids),
    dueDate: a.due_date ? parseDate("due_date", a.due_date) : undefined,
    startDate: a.start_date ? parseDate("start_date", a.start_date) : undefined,
  };
}

/** 課題キー（PROJ-123）から、プロジェクトキー（PROJ）を取る。数値の課題 ID なら課題を引いて決める。 */
async function projectKeyOfIssue(
  issueIdOrKey: string,
  loadIssue: () => Promise<{ issueKey?: string }>,
): Promise<string> {
  let key = issueIdOrKey;
  if (/^\d+$/.test(issueIdOrKey)) {
    const issue = await loadIssue();
    if (!issue?.issueKey) {
      throw new ArgumentError(`failed to resolve issue ID "${issueIdOrKey}": issue key is missing`);
    }
    key = issue.issueKey;
  }
  const at = key.lastIndexOf("-");
  return at <= 0 ? key : key.slice(0, at);
}

const SHARED_FIELDS = {
  description: "Issue description",
  priority: "Priority ID",
  assignee: "Assignee user ID",
  categories: 'Comma-separated category IDs (e.g. "10,20")',
  engagement: "Engagement name; sets both the engagement category and the parent issue",
  versions: "Comma-separated version IDs",
  milestones: "Comma-separated milestone IDs",
  notified: "Comma-separated user IDs to notify",
  due: "Due date in YYYY-MM-DD format",
  start: "Start date in YYYY-MM-DD format",
} as const;

/** 例にある「中」の ID。優先度の ID が固定とは公式に明記されていないので、一覧にあるときだけ使う。 */
const NORMAL_PRIORITY_ID = 3;

/**
 * priority_id 省略時の既定値を GET /priorities から決める。Backlog の課題追加は priorityId 必須
 * （省略も 0 も error.invalid : priorityId）。id 3 があれば 3、なければ id 順の中央の要素。
 * 名前は言語で変わるので使わない。決められなければ argument_error。
 */
async function resolveDefaultPriorityId(client: BacklogClient): Promise<number> {
  const list = (await client.request<{ id: number; name?: string }[]>("GET", "/priorities")) ?? [];
  const sorted = [...list].sort((x, y) => x.id - y.id);
  if (sorted.some((p) => p.id === NORMAL_PRIORITY_ID)) return NORMAL_PRIORITY_ID;
  const middle = sorted[Math.floor((sorted.length - 1) / 2)];
  if (!middle) {
    throw new ArgumentError(
      "priority_id を指定してください(優先度の一覧を取得できず、既定値を決められませんでした)",
    );
  }
  return middle.id;
}

export const issueCreate = defineTool({
  name: "logbutler_issue_create",
  title: "課題作成",
  description: "Create a new issue",
  category: "WriteNonIdempotent",
  toolset: "issue",
  // GetProject 1 + 規約(課題種別 1 + 10 ページ) + カテゴリ 1 + 案件の親課題 10 ページ + 優先度 1 + POST 1
  maxApiCalls: 25,
  inputSchema: z.object({
    project_key: reqStr("Project key"),
    summary: reqStr("Issue summary"),
    issue_type_id: reqInt("Issue type ID"),
    description: optStr(SHARED_FIELDS.description),
    priority_id: optInt(SHARED_FIELDS.priority),
    assignee_id: optInt(SHARED_FIELDS.assignee),
    parent_issue_id: optInt("Parent issue ID for creating a child issue"),
    category_ids: optStr(SHARED_FIELDS.categories),
    engagement: optStr(SHARED_FIELDS.engagement),
    version_ids: optStr(SHARED_FIELDS.versions),
    milestone_ids: optStr(SHARED_FIELDS.milestones),
    notified_user_ids: optStr(SHARED_FIELDS.notified),
    due_date: optStr(SHARED_FIELDS.due),
    start_date: optStr(SHARED_FIELDS.start),
  }),
  handler: async (a, { client }) => {
    requireId("issue_type_id", a.issue_type_id);
    const v = parseListsAndDates(a);
    const projectId = await resolveProjectId(client, a.project_key);

    let categoryIds = v.categoryIds;
    let parentIssueId = positiveOrUndefined(a.parent_issue_id);
    if (a.engagement !== undefined) {
      const ref = await resolveEngagement(client, a.project_key, a.engagement);
      // 明示指定（category_ids は空文字も明示）があれば上書きしない。
      if (a.category_ids === undefined) categoryIds = [ref.categoryId];
      if (a.parent_issue_id === undefined && ref.parentIssueId !== 0) {
        parentIssueId = ref.parentIssueId;
      }
    }

    const priorityId = a.priority_id ?? (await resolveDefaultPriorityId(client));

    return client.request("POST", "/issues", {
      form: {
        projectId,
        summary: a.summary,
        issueTypeId: a.issue_type_id,
        // 明示された値（0 も）はそのまま送り、検証は Backlog に任せる。未指定のときだけ一覧から決める。
        priorityId,
        description: nonEmpty(a.description),
        assigneeId: positiveOrUndefined(a.assignee_id),
        parentIssueId,
        categoryId: categoryIds ?? [],
        versionId: v.versionIds ?? [],
        milestoneId: v.milestoneIds ?? [],
        notifiedUserId: v.notifiedUserIds ?? [],
        dueDate: v.dueDate,
        startDate: v.startDate,
      },
    });
  },
});

/** 変更がなかった更新に対する Backlog の応答(HTTP 400・code=7・message が "No comment content.")。 */
function isNoChangeUpdate(e: unknown): boolean {
  return (
    e instanceof BacklogApiError &&
    e.status === 400 &&
    e.backlogCode === 7 &&
    e.backlogMessage === "No comment content."
  );
}

interface TargetIssue {
  id?: number;
  issueKey?: string;
  parentIssueId?: number | null;
}

/**
 * 対象の課題が案件の親課題そのもの、またはその子・孫(親・親の親が案件の親課題)なら true。
 * 親を付け替えると孫が 2 階層目に引き上がって途中の課題との関係が切れ、自分自身を親にすると
 * parentChildIssue.1 になるため、その場合は親を変えない(ADR 0015)。階層は最大 3 なので祖先は 2 段まで。
 */
async function hasEngagementAncestor(
  client: BacklogClient,
  target: TargetIssue,
  engagementParentId: number,
): Promise<boolean> {
  if (target.id === engagementParentId) return true;
  const parentId = target.parentIssueId;
  if (!parentId) return false;
  if (parentId === engagementParentId) return true;
  const parent = await client.request<TargetIssue>("GET", `/issues/${seg(parentId)}`);
  return parent?.parentIssueId === engagementParentId;
}

export const issueUpdate = defineTool({
  name: "logbutler_issue_update",
  title: "課題更新",
  description: "Update an existing issue",
  category: "WriteIdempotent",
  toolset: "issue",
  // 対象の課題 1 + 案件の解決 23(GetProject 1 + 規約(課題種別 1 + 10 ページ) + カテゴリ 1 + 案件の親課題 10 ページ)
  // + 親の課題 1 + PATCH 1 + 変更なしの読み戻し 1(ADR 0006・0015)
  maxApiCalls: 27,
  inputSchema: z.object({
    issue_key: reqStr("Issue key (e.g. PROJECT-123)"),
    summary: optStr("New summary"),
    description: optStr("New description"),
    status_id: optInt("Status ID"),
    priority_id: optInt(SHARED_FIELDS.priority),
    assignee_id: optInt(SHARED_FIELDS.assignee),
    issue_type_id: optInt("Issue type ID"),
    parent_issue_id: optInt("Parent issue ID (0 to remove parent)"),
    category_ids: optStr(SHARED_FIELDS.categories),
    engagement: optStr(
      `${SHARED_FIELDS.engagement}. When parent_issue_id is omitted the parent is left unchanged if the issue is the engagement's parent issue itself or already has it as an ancestor (parent or grandparent), so grandchild issues keep their structure`,
    ),
    version_ids: optStr(SHARED_FIELDS.versions),
    milestone_ids: optStr(SHARED_FIELDS.milestones),
    notified_user_ids: optStr(SHARED_FIELDS.notified),
    due_date: optStr(SHARED_FIELDS.due),
    start_date: optStr(SHARED_FIELDS.start),
    comment: optStr("Comment to add with the update"),
  }),
  handler: async (a, { client }) => {
    const v = parseListsAndDates(a);
    let categoryIds = v.categoryIds;
    let parentIssueId = a.parent_issue_id;
    // 対象の課題の GET は、課題キーの解決と祖先の確認で共有する(1 回だけ)。
    let target: Promise<TargetIssue> | undefined;
    const loadTarget = () => {
      target ??= client.request<TargetIssue>("GET", `/issues/${seg(a.issue_key)}`);
      return target;
    };
    if (a.engagement !== undefined) {
      const projectKey = await projectKeyOfIssue(a.issue_key, loadTarget);
      const ref = await resolveEngagement(client, projectKey, a.engagement);
      if (a.category_ids === undefined) categoryIds = [ref.categoryId];
      if (
        a.parent_issue_id === undefined &&
        ref.parentIssueId !== 0 &&
        !(await hasEngagementAncestor(client, await loadTarget(), ref.parentIssueId))
      ) {
        parentIssueId = ref.parentIssueId;
      }
    }

    const hasField =
      a.summary !== undefined ||
      a.description !== undefined ||
      a.status_id !== undefined ||
      a.priority_id !== undefined ||
      a.assignee_id !== undefined ||
      a.issue_type_id !== undefined ||
      parentIssueId !== undefined ||
      categoryIds !== undefined ||
      v.versionIds !== undefined ||
      v.milestoneIds !== undefined ||
      v.notifiedUserIds !== undefined ||
      v.dueDate !== undefined ||
      v.startDate !== undefined ||
      a.comment !== undefined;
    if (!hasField) throw new ArgumentError("at least one field to update must be specified");

    try {
      return await client.request("PATCH", `/issues/${seg(a.issue_key)}`, {
        form: {
          summary: a.summary,
          description: a.description,
          statusId: a.status_id,
          priorityId: a.priority_id,
          assigneeId: a.assignee_id,
          issueTypeId: a.issue_type_id,
          // 0 は親の解除。Backlog には空文字で送る（backlog4j と同じ。公式ドキュメントに記載なし）。
          parentIssueId: parentIssueId === 0 ? "" : parentIssueId,
          categoryId: categoryIds ?? [],
          versionId: v.versionIds ?? [],
          milestoneId: v.milestoneIds ?? [],
          notifiedUserId: v.notifiedUserIds ?? [],
          dueDate: v.dueDate,
          startDate: v.startDate,
          comment: a.comment,
        },
      });
    } catch (e) {
      // 現在と同じ値だけの更新は、実 Backlog が HTTP 400 code=7 "No comment content." を返す。何も変わらなかった
      // だけで失敗ではない(このツールは冪等)ので、その 400 に限り、課題を GET して成功として返す。
      if (isNoChangeUpdate(e)) return client.request("GET", `/issues/${seg(a.issue_key)}`);
      throw e;
    }
  },
});

// --- コメント ---

/** content が空なら別名 body。どちらも空なら argument_error。 */
function commentContent(a: { content?: string; body?: string }): string {
  const content = nonEmpty(a.content) ?? nonEmpty(a.body);
  if (content === undefined) throw new ArgumentError("content (or body) is required");
  return content;
}

export const issueCommentAdd = defineTool({
  name: "logbutler_issue_comment_add",
  title: "課題コメント追加",
  description: "Add a comment to an issue",
  category: "WriteNonIdempotent",
  toolset: "issue",
  inputSchema: z.object({
    issue_key: reqStr("Issue key (e.g. PROJECT-123)"),
    content: optStr("Comment content (alias: body)"),
    body: optStr("Alias for content"),
    notified_user_ids: optStr("Comma-separated user IDs to notify"),
  }),
  handler: ({ issue_key, ...a }, { client }) => {
    const content = commentContent(a);
    const notified = parseCsvInts("notified_user_ids", a.notified_user_ids);
    return client.request("POST", `/issues/${seg(issue_key)}/comments`, {
      form: { content, notifiedUserId: notified ?? [] },
    });
  },
});

export const issueCommentUpdate = defineTool({
  name: "logbutler_issue_comment_update",
  title: "課題コメント更新",
  description: "Update a comment on an issue",
  category: "WriteIdempotent",
  toolset: "issue",
  inputSchema: z.object({
    issue_key: reqStr("Issue key (e.g. PROJECT-123)"),
    comment_id: reqInt("Comment ID"),
    content: optStr("New comment content (alias: body)"),
    body: optStr("Alias for content"),
  }),
  handler: ({ issue_key, comment_id, ...a }, { client }) => {
    requireId("comment_id", comment_id);
    const content = commentContent(a);
    return client.request("PATCH", `/issues/${seg(issue_key)}/comments/${seg(comment_id)}`, {
      form: { content },
    });
  },
});

// --- 関連課題（Backlog の公式 API ドキュメントにない API。logvalet の issue_related.go と同じパス） ---

export const issueRelatedAdd = defineTool({
  name: "logbutler_issue_related_add",
  title: "関連課題追加",
  description:
    "Add a related issue to an issue. target_issue_id is the numeric issue ID (not the issue key).",
  category: "WriteIdempotent",
  toolset: "issue",
  inputSchema: z.object({
    issue_key: reqStr("Issue key (e.g. PROJECT-123)"),
    target_issue_id: reqInt("Numeric ID of the issue to relate (not the issue key)"),
  }),
  handler: ({ issue_key, target_issue_id }, { client }) => {
    requireId("target_issue_id", target_issue_id);
    return client.request("POST", `/issues/${seg(issue_key)}/relatedIssues`, {
      form: { targetIssueId: target_issue_id },
    });
  },
});

export const issueRelatedDelete = defineTool({
  name: "logbutler_issue_related_delete",
  title: "関連課題削除",
  description:
    "Delete a related issue link from an issue. related_issue_id is the relation ID returned by logvalet_issue_related_list.",
  category: "Destructive",
  toolset: "issue",
  inputSchema: z.object({
    issue_key: reqStr("Issue key (e.g. PROJECT-123)"),
    related_issue_id: reqInt("Relation ID to delete (from logvalet_issue_related_list)"),
  }),
  handler: async ({ issue_key, related_issue_id }, { client }) => {
    requireId("related_issue_id", related_issue_id);
    const deleted = await client.request(
      "DELETE",
      `/issues/${seg(issue_key)}/relatedIssues/${seg(related_issue_id)}`,
    );
    // 未公開 API なので、204・空本文のこともある。その場合は他の書き込みツールと同じ {result: ok}。
    return deleted ?? { result: "ok" };
  },
});

// --- 添付 ---

export const issueAttachmentDelete = defineTool({
  name: "logbutler_issue_attachment_delete",
  title: "添付ファイル削除",
  description: "Delete an attachment from an issue",
  category: "Destructive",
  toolset: "issue",
  inputSchema: z.object({
    issue_key: reqStr("Issue key (e.g. PROJECT-123)"),
    attachment_id: reqInt("Attachment ID"),
  }),
  handler: ({ issue_key, attachment_id }, { client }) => {
    requireId("attachment_id", attachment_id);
    return client.request("DELETE", `/issues/${seg(issue_key)}/attachments/${seg(attachment_id)}`);
  },
});

export const issueDelete = defineTool({
  name: "logbutler_issue_delete",
  title: "課題削除",
  description:
    "Delete an issue permanently (cannot be undone; its comments, attachments and relations are lost too). confirm_issue_key must exactly equal issue_key",
  category: "Destructive",
  toolset: "issue",
  inputSchema: z.object({
    issue_key: reqStr("Issue key (e.g. PROJECT-123)"),
    confirm_issue_key: reqStr("Must be exactly the same as issue_key; confirms the deletion"),
  }),
  handler: ({ issue_key, confirm_issue_key }, { client }) => {
    // 取り消せない操作なので、Backlog を呼ぶ前に二重の指定で確かめる(ADR 0016)。
    if (confirm_issue_key !== issue_key) {
      throw new ArgumentError(
        "confirm_issue_key must exactly match issue_key to delete the issue (nothing was deleted)",
      );
    }
    return client.request("DELETE", `/issues/${seg(issue_key)}`);
  },
});

/** インライン base64 の上限（デコード後）。logvalet と同じ 4 MiB。 */
export const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;

const MAX_BASE64_CHARS = Math.ceil(MAX_UPLOAD_BYTES / 3) * 4 * 1.25;

/** `/` と `\` の両方を区切りとみなしたベース名。空・`.`・`..` は不可。 */
function attachmentBaseName(fileName: string): string {
  const base = fileName.replaceAll("\\", "/").split("/").pop() ?? "";
  if (base === "" || base === "." || base === "..") {
    throw new ArgumentError(`file_name must name a file (got "${fileName}")`);
  }
  return base;
}

function decodeUpload(base64: string): Uint8Array<ArrayBuffer> {
  // 明らかに大きい入力はデコードしない（メモリを無駄に確保しない）。上限ちょうどの base64 に
  // 改行（MIME 形式の 76 文字ごと）が混ざっても通るよう 25% の余裕を見る。境界は下のデコード後の実サイズで決める。
  if (base64.length > MAX_BASE64_CHARS) {
    throw new ArgumentError(
      `decoded file content would exceed ${MAX_UPLOAD_BYTES} bytes (base64 length ${base64.length})`,
    );
  }
  let binary: string;
  try {
    binary = atob(base64);
  } catch {
    throw new ArgumentError("file_content_base64 is not valid base64");
  }
  if (binary.length > MAX_UPLOAD_BYTES) {
    throw new ArgumentError(
      `decoded file content exceeds ${MAX_UPLOAD_BYTES} bytes (got ${binary.length})`,
    );
  }
  // 実 Backlog は 0 バイトのファイルを HTTP 400 code=1 Internal error で拒否する。送る前に弾く。
  if (binary.length === 0) {
    throw new ArgumentError(
      "file_content_base64 must not be empty (0-byte files cannot be attached)",
    );
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** 添付アップロードの URL 経路(ADR 0018)の案内。prepare の description と応答に同じことを書く。 */
const UPLOAD_URL_GUIDE =
  "The upload_url is a secret upload URL (do not share or log it), valid for 60 seconds: start the PUT within 60 seconds (e.g. curl -sS --fail -T <path> '<upload_url>'); if the PUT returns 404, call logbutler_issue_attachment_prepare again. Then, within 15 minutes after the PUT succeeded, call logbutler_issue_attachment_upload with issue_key, file_name and upload_id.";

export const issueAttachmentUploadPrepare = defineTool({
  name: "logbutler_issue_attachment_prepare",
  title: "添付ファイルアップロード URL 発行",
  description: `Issue an upload URL (upload_url) for attaching a file without base64: returns upload_id, upload_url (max ${MAX_URL_UPLOAD_BYTES} bytes) and expires_at (the deadline to start the PUT). ${UPLOAD_URL_GUIDE} For clients that can run a shell command (e.g. curl).`,
  // 冪等キャッシュ(WriteNonIdempotent)で包むと、同じ URL が 5 分間返り、capability URL が `idem:` に残る。
  // 呼ぶたびに別の URL を発行するので、注釈だけ idempotentHint=false にする(ADR 0018)。
  category: "WriteIdempotent",
  idempotentHint: false,
  toolset: "issue",
  inputSchema: z.object({}),
  handler: async (_a, { uploads, now }) => {
    if (!uploads) throw uploadsUnavailable();
    const { id, expiresAt } = await createUploadTicket(uploads.bucket, uploads.userId, now()).catch(
      (e: unknown) => {
        throw asUploadError(e);
      },
    );
    const url = uploadUrl(uploads.baseUrl, id);
    return {
      upload_id: id,
      upload_url: url,
      expires_at: expiresAt.toISOString(),
      max_bytes: MAX_URL_UPLOAD_BYTES,
      curl: `curl -sS --fail -T <path> '${url}'`,
      instructions: UPLOAD_URL_GUIDE,
    };
  },
});

/** binding(UPLOAD_BUCKET)が無い Worker。フラグではなく「機能が物理的に動かない」(ADR 0018)。 */
function uploadsUnavailable(): ArgumentError {
  return new ArgumentError(
    "upload_id is not available on this server (no upload storage is configured). Use file_content_base64 instead.",
  );
}

export const issueAttachmentUpload = defineTool({
  name: "logbutler_issue_attachment_upload",
  title: "添付ファイルアップロード",
  // logvalet の説明文から file_paths（サーバー上のパス）の記述を除いた。Workers にはファイルシステムがない。
  description:
    "Upload a file and attach it to an issue. Specify file_name + file_content_base64 (inline base64 content, decoded size <= 4MB), or file_name + upload_id (from logbutler_issue_attachment_prepare, after the file was PUT to its upload_url). mime_type is currently advisory and not forwarded to Backlog.",
  category: "WriteNonIdempotent",
  toolset: "issue",
  inputSchema: z.object({
    issue_key: reqStr("Issue key (e.g. PROJECT-123)"),
    file_name: optStr(
      "File name for inline upload (e.g. asset9.png). Required when file_content_base64 or upload_id is set.",
    ),
    file_content_base64: optStr(
      "Base64-encoded file content for inline upload. Decoded size must be <= 4MB.",
    ),
    upload_id: optStr(
      "upload_id from logbutler_issue_attachment_prepare (the file must already be PUT to its upload_url). Mutually exclusive with file_content_base64.",
    ),
    mime_type: optStr(
      "MIME type hint (e.g. image/png). Advisory only; Backlog determines content type from filename.",
    ),
  }),
  handler: async (a, { client, uploads, now }) => {
    if (a.upload_id !== undefined && a.file_content_base64 !== undefined) {
      throw new ArgumentError("specify either file_content_base64 or upload_id, not both");
    }
    if (a.upload_id !== undefined) {
      if (!a.file_name) throw new ArgumentError("file_name is required when upload_id is set");
      const safeName = attachmentBaseName(a.file_name);
      if (!uploads) throw uploadsUnavailable();
      // 401(BacklogUnauthorizedError)などの LogbutlerError はそのまま。R2 の想定外の失敗だけ包む。
      return attachUploadedFile(uploads, client, now().getTime(), {
        uploadId: a.upload_id,
        issueKey: a.issue_key,
        fileName: a.file_name,
        safeName,
      }).catch((e: unknown) => {
        throw asUploadError(e);
      });
    }
    // 空の base64（0 バイト）は decodeUpload が argument_error にする。
    if (a.file_content_base64 === undefined) {
      throw new ArgumentError("file_content_base64 (or upload_id) is required");
    }
    if (!a.file_name)
      throw new ArgumentError("file_name is required when file_content_base64 is set");
    const safeName = attachmentBaseName(a.file_name);
    const bytes = decodeUpload(a.file_content_base64);

    const form = new FormData();
    form.append("file", new Blob([bytes]), safeName);
    const uploaded = await client.request<{ id: number }>("POST", "/space/attachment", {
      multipart: form,
    });
    return client.request("PATCH", `/issues/${seg(a.issue_key)}`, {
      form: { attachmentId: [uploaded.id] },
    });
  },
});
