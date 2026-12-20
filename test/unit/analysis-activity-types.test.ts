import { describe, expect, it } from "vitest";
import { activityTypeName } from "../../src/analysis/activity-types";

// Backlog 公式(Get Recent Updates の type)に合わせた表。27〜33 は公式に存在しない。
const EXPECTED: Record<number, string> = {
  1: "issue_created",
  2: "issue_updated",
  3: "issue_commented",
  4: "issue_deleted",
  5: "wiki_created",
  6: "wiki_updated",
  7: "wiki_deleted",
  8: "file_added",
  9: "file_updated",
  10: "file_deleted",
  11: "svn_committed",
  12: "git_pushed",
  13: "git_created",
  14: "issue_multi_updated",
  15: "project_user_added",
  16: "project_user_deleted",
  17: "comment_notification",
  18: "pr_created",
  19: "pr_updated",
  20: "pr_commented",
  21: "pr_deleted",
  22: "milestone_created",
  23: "milestone_updated",
  24: "milestone_deleted",
  25: "project_group_added",
  26: "project_group_deleted",
  34: "status_deleted",
  35: "issue_dates_multi_updated",
  36: "document_created",
  37: "document_deleted",
  38: "document_title_updated",
  39: "document_revision_updated",
  40: "document_commented",
  41: "document_comment_updated",
  42: "document_comment_deleted",
  43: "document_comment_reply_created",
  44: "document_comment_reply_updated",
  45: "document_comment_reply_deleted",
  46: "document_attachment_added",
  47: "issue_multi_created",
  48: "document_multi_created",
  49: "document_mentioned",
  50: "related_issue_added",
  51: "related_issue_deleted",
};

describe("activityTypeName(Backlog の type 番号 → 名前。1 か所に集約)", () => {
  it("公式の type(1〜26, 34〜51)の名前", () => {
    for (const [type, name] of Object.entries(EXPECTED)) {
      expect(activityTypeName(Number(type)), `type ${type}`).toBe(name);
    }
  });
  it("21 は pr_deleted(Pull Request Deleted)。pr_merged ではない", () => {
    expect(activityTypeName(21)).toBe("pr_deleted");
    expect(Object.keys(EXPECTED).map((k) => activityTypeName(Number(k)))).not.toContain(
      "pr_merged",
    );
  });
  it("公式にない 27〜33 は unknown_<番号>", () => {
    for (let t = 27; t <= 33; t++) expect(activityTypeName(t)).toBe(`unknown_${t}`);
  });
  it("名前は重複しない", () => {
    const names = Object.values(EXPECTED);
    expect(new Set(names).size).toBe(names.length);
  });
  it("範囲外・未知の番号は unknown_<番号>", () => {
    expect(activityTypeName(0)).toBe("unknown_0");
    expect(activityTypeName(-1)).toBe("unknown_-1");
    expect(activityTypeName(52)).toBe("unknown_52");
    expect(activityTypeName(99)).toBe("unknown_99");
  });
  it("Object.prototype のキーに引っかからない", () => {
    expect(activityTypeName(Number.NaN)).toBe("unknown_NaN");
  });
});
