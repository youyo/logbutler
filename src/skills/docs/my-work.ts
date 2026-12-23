/** 自分の作業の確認。my_tasks(toolset analysis)が無ければ配らない。 */
import type { SkillDoc } from "../types";

export const myWork: SkillDoc = {
  name: "my-work",
  description:
    "自分の担当課題・期限・ウォッチ中の課題・通知を Logbutler で集め、今日と今週にやることを優先順に並べる。「今日やること」「今週のタスク」「期限切れの課題」「自分の担当」「ウォッチしている課題」「未読の通知」などと頼まれたときに使う。チーム全体の負荷やプロジェクトの健全性を見るときは使わない。",
  requiredTools: ["logbutler_my_tasks"],
  optionalTools: [
    "logbutler_issue_list",
    "logbutler_watching_list",
    "logbutler_notification_count",
    "logbutler_notification_list",
    "logbutler_issue_get",
  ],
  body: `# 自分の作業を確かめる

自分の担当課題・期限・ウォッチ中の課題・通知を集め、やることを優先順に並べる。

## 手順

1. \`logbutler_my_tasks\` を 1 回呼ぶ。期限切れの担当課題(\`overdue\`)、期間内に期限が来る担当課題(\`upcoming\`)、ウォッチ中の未完了の課題(\`watching\`)がまとめて返る。プロジェクトを横断する。
   - \`mode\`: \`week\`(既定。今週の月曜〜日曜)か \`next\`(次の 4〜6 営業日)。「今日・明日」と聞かれたら \`next\`、「今週」なら \`week\`。
   - \`stale_days\`(既定 7): ウォッチ中の課題を「停滞」とみなす、更新のない日数。
   - 利用者が Asia/Tokyo 以外にいるなら \`timezone\` を渡す(期限の判定が変わる)。
   - \`warnings\` に \`watching_truncated\` などがあれば、結果が一部だけだと伝える。
2. 期限の無い担当課題や、期間の外を見たいときは \`logbutler_issue_list\` で補う。
   - 例: \`assignee_id=me\`、\`status_id=not-closed\`、\`detail=summary\`、\`sort=dueDate\`、\`order=asc\`
   - 期限で絞るなら \`due_date\` に \`overdue\`・\`today\`・\`this-week\`・\`this-month\`・\`YYYY-MM-DD:YYYY-MM-DD\` のどれかを渡す。
   - プロジェクトを絞るなら \`project_keys\`(カンマ区切り)。
3. ウォッチの一覧そのものが要るときは \`logbutler_watching_list\`(\`user_id=me\`)。\`logbutler_my_tasks\` の \`watching\` は、同じ応答の \`overdue\` と \`upcoming\` に入った課題と、完了した課題を除いている。期限の無い担当課題などは残るので、手順 2 の結果と重なったら 1 回だけ書く。
4. 通知は \`logbutler_notification_count\`(\`already_read=false\` で未読の数)で数を見て、中身が要るときだけ \`logbutler_notification_list\`(新しい順。\`count\` で件数)を呼ぶ。どちらも読み取り専用のツール(Logbutler は既読にする API を呼ばない)。既読にするのは Backlog の画面。
5. 気になる課題の詳細は \`logbutler_issue_get\`(\`detail=summary\`)で開く。経緯まで追うときは、issue-investigate スキルが配られていればそれに移る(toolsets の絞り込みによっては配られない)。

## まとめ方

- 件数(\`summary\` の \`overdue_count\`・\`upcoming_count\`・\`watching_count\`)を先頭に書く。
- 期限切れ → 今日 → 今週 → 期限なし → ウォッチ の順に並べる。期限切れは、期限の古い順。
- 各行は「課題キー・件名・状態・期限」。ウォッチ中の課題は、担当者の名前も添える(自分の担当とは限らないため)。
- 停滞(\`is_stale\`)と期限超過(\`is_overdue\`)には印を付けて目立たせる。

## 注意

- 完了かどうかを状態の名前や ID で判断しない。\`status_id=not-closed\` を使う。
- 状態の変更やコメントの投稿は、このスキルの範囲外。
`,
};
