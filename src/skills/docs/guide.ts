/** 入口。必須は無く、使えないツールは末尾の節に並ぶ。 */
import type { SkillDoc } from "../types";

export const guide: SkillDoc = {
  name: "guide",
  description:
    "Logbutler(Backlog の MCP サーバー)のツールを使い始めるときの入口。作業ごとにどのツールとスキルを使うか、一覧を小さく取る方法(detail=summary・max_response_tokens)、日付の扱い(timezone)、ID を決め打ちしない方法、エラーの読み方をまとめる。Logbutler で Backlog の課題・プロジェクト・Wiki を扱い始めるとき、どのツールを使えばよいか迷ったとき、response_too_large や argument_error が返ったときに使う。",
  requiredTools: [],
  optionalTools: [
    "logbutler_project_list",
    "logbutler_user_me",
    "logbutler_search",
    "logbutler_project_conventions",
    "logbutler_issue_list",
    "logbutler_issue_get",
    "logbutler_watching_list",
    "logbutler_meta_statuses",
    "logbutler_meta_issue_types",
    "logbutler_meta_categories",
    "logbutler_meta_version",
    "logbutler_meta_custom_field",
    "logbutler_feedback",
  ],
  body: `# Logbutler の使い方(入口)

Logbutler は Backlog を MCP のツールで扱うサーバーで、ツール名はすべて \`logbutler_\` で始まる。このスキルは、ツールの選び方と、どの作業にも共通する勘所をまとめる。

## 作業ごとのスキル

| 作業 | スキル |
|---|---|
| 自分の担当・期限・ウォッチ・通知を確かめる | my-work |
| 1 つの課題の状況・経緯を調べる | issue-investigate |
| 課題を 1 件作る | issue-create |

スキルの一覧に無いものは、その作業に要るツールがこの接続で公開されていない(下の「公開されるツール」)。

## 最初の一手

- 対象のプロジェクトが分からなければ、\`logbutler_project_list\` でプロジェクトキーを確かめる。キーを推測しない。
- 自分が誰かは \`logbutler_user_me\` で分かる。
- キーワードから探すときは \`logbutler_search\` を使う。課題・ドキュメント・Wiki を横断して探せる(\`detail=snippet\` が既定)。
- プロジェクトが決まったら、分類や書き込みの前に \`logbutler_project_conventions\` で運用規約を読む。\`adopted\` が true なら、課題は案件(engagement)に属する決まりになっている。

## 読み取りの勘所

- 一覧は小さく取る。\`logbutler_issue_list\` は \`detail=summary\` で呼び、本文が要る課題だけ \`logbutler_issue_get\` で開く(\`detail=summary\` なら説明文つきの要約になる)。
- ページは \`count\`(課題の一覧は既定 20・最大 100)と \`offset\` で送る。
- 応答が大きすぎると、切り詰めずに \`response_too_large\` のエラーになる。読み取りのツールには引数 \`max_response_tokens\`(既定 50000)がある。まず条件(\`project_keys\`・期間・\`count\`)を絞って呼び直す。上限を上げる(0 で無効)のは、全体が本当に要るときだけにする。
- 「今日」「今週」は引数 \`timezone\`(既定 Asia/Tokyo)で決まる。利用者が別のタイムゾーンにいるなら渡す。
- \`logbutler_issue_list\` の \`due_date\` と \`start_date\` は、\`overdue\`(\`due_date\` だけ)・\`today\`・\`this-week\`・\`this-month\`・\`YYYY-MM-DD\`・\`YYYY-MM-DD:YYYY-MM-DD\` を受ける。
- 未完了の課題は \`status_id=not-closed\` で絞る。プロジェクトごとの状態一覧から、完了以外(独自の状態を含む)を選んでくれる。
- 担当者の \`assignee_id\` と、ウォッチの \`logbutler_watching_list\` の \`user_id\` は \`me\` を受ける。

## ID を決め打ちしない

状態・種別・カテゴリ・バージョン・カスタム属性の ID はプロジェクトごとに違う。名前から推測せず、使う前に取得する。

- 状態: \`logbutler_meta_statuses\`
- 種別: \`logbutler_meta_issue_types\`
- カテゴリ: \`logbutler_meta_categories\`
- バージョン・マイルストーン: \`logbutler_meta_version\`
- カスタム属性: \`logbutler_meta_custom_field\`

課題の ID(数値)と課題キー(\`PROJ-123\`)は別物。子課題の絞り込み(\`parent_issue_ids\`)や親課題の指定(\`parent_issue_id\`)には数値の ID を使う。

## エラーの読み方

エラーは \`{"schema_version":"1","error":{"code":"...","message":"...","retryable":false}}\` の形で返る。

- \`argument_error\`: 引数の誤り。message を読んで直す。同じ引数のまま再試行しない。
- \`not_found\` / \`permission_error\`: キーの誤りか、権限が無い。キーを確かめ、権限の問題なら利用者に伝える。
- \`response_too_large\`: 上の「読み取りの勘所」のとおり、条件を絞る。
- \`authentication_error\`: 再接続(再認可)が要る。利用者に伝える。
- \`retryable\` が true のときだけ、時間を置いて再試行してよい。

## 公開されるツール

接続 URL のクエリで、公開されるツールが変わる。\`toolsets\`(例 \`toolsets=issue,meta\`)で種類が絞られ、\`read_only=true\` では書き込みのツールが消える。使いたいツールが無いときは、別のツールで無理に代用しない。接続の設定で隠れていることを利用者に伝える。

## 不具合を見つけたら

Logbutler 自体の不具合や要望は、利用者が頼んだときに \`logbutler_feedback\` で報告の案内を受け取る(案内を返すだけで、どこにも送らない)。
`,
};
