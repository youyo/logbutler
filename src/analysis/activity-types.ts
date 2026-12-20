/**
 * Backlog の activity type 番号 → 名前(spec §12)。logvalet は analysis と digest の 2 か所に同じ表を
 * 持っていた。ここに 1 か所だけ置き、timeline / activity_stats / M05B の digest が使う。
 *
 * 正本は Backlog 公式の Get Recent Updates の type(1〜26、34〜51)。27〜33 は公式に存在しないので
 * `unknown_<番号>` のままにする。21 は公式では Pull Request Deleted(logvalet の `pr_merged` は誤り。ADR 0006)。
 * 名前の付け方は既存の 1〜20 にそろえる(snake_case、Pull Request は `pr_`、Git Repository は `git_`)。
 */
const NAMES: ReadonlyMap<number, string> = new Map([
  [1, "issue_created"],
  [2, "issue_updated"],
  [3, "issue_commented"],
  [4, "issue_deleted"],
  [5, "wiki_created"],
  [6, "wiki_updated"],
  [7, "wiki_deleted"],
  [8, "file_added"],
  [9, "file_updated"],
  [10, "file_deleted"],
  [11, "svn_committed"],
  [12, "git_pushed"],
  [13, "git_created"], // Git Repository Created
  [14, "issue_multi_updated"],
  [15, "project_user_added"],
  [16, "project_user_deleted"],
  [17, "comment_notification"], // Comment Notification Added
  [18, "pr_created"], // Pull Request Added
  [19, "pr_updated"],
  [20, "pr_commented"], // Comment Added on Pull Request
  [21, "pr_deleted"], // Pull Request Deleted
  [22, "milestone_created"],
  [23, "milestone_updated"],
  [24, "milestone_deleted"],
  [25, "project_group_added"],
  [26, "project_group_deleted"],
  // 27〜33 は公式にない
  [34, "status_deleted"],
  [35, "issue_dates_multi_updated"], // Issue Dates Multi Updated
  [36, "document_created"],
  [37, "document_deleted"],
  [38, "document_title_updated"],
  [39, "document_revision_updated"],
  [40, "document_commented"],
  [41, "document_comment_updated"],
  [42, "document_comment_deleted"],
  [43, "document_comment_reply_created"],
  [44, "document_comment_reply_updated"],
  [45, "document_comment_reply_deleted"],
  [46, "document_attachment_added"],
  [47, "issue_multi_created"],
  [48, "document_multi_created"],
  [49, "document_mentioned"],
  [50, "related_issue_added"],
  [51, "related_issue_deleted"],
]);

export const activityTypeName = (type: number): string => NAMES.get(type) ?? `unknown_${type}`;
