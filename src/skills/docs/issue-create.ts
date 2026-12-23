/** 課題を作る。種別の ID(必須の引数)を取れない接続では配らない。Destructive のツールは挙げない(cto の決裁)。 */
import { WRITE_CONFIRMATION_NOTE } from "../note";
import type { SkillDoc } from "../types";

export const issueCreate: SkillDoc = {
  name: "issue-create",
  description:
    "運用規約と重複を確かめてから、Logbutler で Backlog の課題を 1 件作る。「課題を作って」「チケットを切って」「タスクを登録して」「バグを起票して」などと頼まれたときに使う。既存の課題の更新や、仕様から複数の課題をまとめて作るときは使わない。",
  requiredTools: ["logbutler_issue_create", "logbutler_meta_issue_types"],
  optionalTools: [
    "logbutler_project_list",
    "logbutler_project_conventions",
    "logbutler_project_users",
    "logbutler_meta_categories",
    "logbutler_meta_version",
    "logbutler_issue_get",
    "logbutler_project_get",
    "logbutler_issue_list",
    "logbutler_issue_attachment_prepare",
    "logbutler_issue_attachment_upload",
  ],
  body: `# 課題を作る

運用規約と重複を確かめてから、課題を 1 件作る。

${WRITE_CONFIRMATION_NOTE}

## 手順

1. プロジェクトを決める。キーが示されていなければ、\`logbutler_project_list\` で候補を出して利用者に選んでもらう。キーを推測しない。
2. \`logbutler_project_conventions\` で運用規約を読む。
   - \`adopted\` が true なら、課題は案件(engagement)に属する。\`conventions.engagements\` の名前から案件を 1 つ選び、\`engagement\` に名前を渡す。カテゴリと親課題は \`engagement\` が決めるので、\`category_ids\` と \`parent_issue_id\` は別に指定しない。
   - 優先度は \`conventions.priority\` に書かれた意味で選ぶ。
   - \`adopted\` が false なら、この手順は飛ばす。
3. 種別を決める。\`logbutler_meta_issue_types\` で一覧を取り、名前から \`issue_type_id\`(必須)を選ぶ。ID を推測しない。
4. 任意の項目は、必要なものだけ集める。1 つずつ質問せず、まとめて確かめる。
   - 担当者: \`logbutler_project_users\` でプロジェクトの参加者を取り、数値の ID を \`assignee_id\` に渡す。
   - カテゴリ: \`logbutler_meta_categories\` から選び、\`category_ids\`(カンマ区切り)に渡す。
   - バージョン・マイルストーン: \`logbutler_meta_version\` から選び、\`version_ids\` / \`milestone_ids\` に渡す。
   - 期限・開始日: \`due_date\` / \`start_date\`(YYYY-MM-DD)。「来週の金曜」のような言い方は、利用者のタイムゾーンで日付に直す。
   - 優先度: \`priority_id\` を省くと既定(中)になる。高・低にするときも ID を推測しない。同じプロジェクトの課題を \`logbutler_issue_get\`(\`detail=full\`。既定)で開き、\`priority\` の ID と名前の対応を確かめる(\`detail=summary\` では名前しか返らない)。
   - 親課題: \`parent_issue_id\`(数値の ID)。孫課題を作れるかはプロジェクトの設定(\`logbutler_project_get\` の \`grandchildIssueEnabled\`)で決まる。作れない階層を指定すると \`argument_error\` が返るので、message を読んで親を選び直す。
5. 重複を確かめる。\`logbutler_issue_list\` を \`project_keys\`・\`keyword\`(件名の主な語)・\`status_id=not-closed\`・\`detail=summary\` で呼ぶ。似た課題があれば利用者に示し、作るかどうかを決めてもらう。
6. \`logbutler_issue_create\` を呼ぶ。必須は \`project_key\`・\`summary\`・\`issue_type_id\`。
   - 応答が途切れたら、呼び直す前に \`logbutler_issue_list\` で作られていないかを確かめる。同じ引数で 5 分以内に呼び直すと最初の結果が返るが、確実ではない。
7. 結果を伝える。課題キー(\`issueKey\`)・件名・案件・担当・期限を示す。作られた内容を確かめるなら \`logbutler_issue_get\`(\`detail=summary\`)を使う。

## ファイルを添付する

作った課題にファイルを付けるときは、課題キーが決まってから次のどちらかで行う。

- シェルのコマンド(curl など)を実行できるクライアント: \`logbutler_issue_attachment_prepare\` で \`upload_url\` と \`upload_id\` を受け取り、60 秒以内にファイルを PUT する(最大 20 MiB)。PUT が成功してから 15 分以内に、\`logbutler_issue_attachment_upload\` を \`issue_key\`・\`file_name\`・\`upload_id\` で呼ぶ。\`upload_url\` は秘密の URL なので、表示も記録もしない。
- それ以外: \`logbutler_issue_attachment_upload\` を \`issue_key\`・\`file_name\`・\`file_content_base64\`(4 MB まで)で呼ぶ。

## 注意

- 複数の課題を作るときも、1 件ずつ順に呼ぶ(並列に呼ばない)。
- 説明文(\`description\`)に、トークンやパスワードなどの秘密の値を書かない。
`,
};
