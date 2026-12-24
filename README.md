# Logbutler

**Your AI Butler for Backlog** — Backlog を AI エージェントから使うための Remote MCP サーバー。
Cloudflare Workers 上で動き、利用者ごとに自分の Backlog アカウントで OAuth 認可する。
前段に Cloudflare MCP Server Portals を置いても、MCP クライアントから直接つないでもよい(Logbutler は DCR 対応の OAuth 付き MCP サーバーとして振る舞う)。

Go 製の Backlog CLI [logvalet](https://github.com/youyo/logvalet) が持つ Remote MCP 機能を TypeScript に移植したもので、
**89 個のツール**(課題・プロジェクト・Wiki・ドキュメント・分析・digest など)を持つ。logvalet との差分は [docs/tool-diff-from-logvalet.md](docs/tool-diff-from-logvalet.md)。

> **商標について**: Backlog は株式会社ヌーラボの登録商標です。Logbutler は個人プロジェクトであり、株式会社ヌーラボとは無関係です。

## 構成

- Cloudflare Workers + KV + Hono。Durable Objects は使わない
- Worker 自身が OAuth 2.1 認可サーバー(`@cloudflare/workers-oauth-provider`)になり、上流の IdP は Backlog OAuth 2.0
- MCP は `@modelcontextprotocol/server` v2 の `createMcpHandler` によるステートレス実装(ADR 0021。以前は `agents` 経由)。MCP 2026-07-28 と旧版の両方に対応
- 1 デプロイ = 1 Backlog スペース(`BACKLOG_SPACE_HOST`)

```
MCP クライアント(Portal など)
   │  /register(DCR) /token /mcp /.well-known/*
   ▼
┌───────────────────────── Logbutler(Cloudflare Worker) ─────────────────────────┐
│ OAuthProvider ──▶ /mcp: Worker 発行トークンを検証 ──▶ MCP サーバー(89 ツール)       │
│       │                                              │                           │
│       │ /authorize /callback /healthz (Hono)          └─▶ Backlog API(利用者のトークン) │
│       ▼                                                                          │
│   KV(OAUTH_KV): クライアント登録・grant(Backlog トークンを含む)・冪等キャッシュ      │
└──────────────────────────────────────────────────────────────────────────────────┘
利用者のブラウザ ──/authorize(同意画面) → Backlog でログイン・同意 → /callback──▶ Worker
```

設計の理由は `docs/adr/` を参照。

- [ADR 0001: Worker 自身を OAuth 認可サーバーにする](docs/adr/0001-oauth-server-in-worker.md)
- [ADR 0002: 認可サーバーと MCP サーバーを 1 つの Worker に同居させる](docs/adr/0002-single-worker-auth-and-mcp.md)
- [ADR 0003: Backlog クライアントの直列化・リトライ・呼び出し上限](docs/adr/0003-backlog-client-serialization-and-retry.md)
- [ADR 0004: ツールの出力形式とエラー形式](docs/adr/0004-tool-output-and-error-format.md)
- [ADR 0005: 書き込みツールの冪等キャッシュ(KV)](docs/adr/0005-idempotency-cache-on-kv.md)
- [ADR 0006: 分析系のページングと呼び出し予算](docs/adr/0006-analysis-paging-and-call-budget.md)
- [ADR 0007: 応答サイズの上限](docs/adr/0007-response-size-limit.md)
- [ADR 0008: 設定のクライアント制御化と MCP 2026-07-28 準拠](docs/adr/0008-client-side-control-and-mcp-2026.md)
- [ADR 0009: Cloudflare Access 連携の削除](docs/adr/0009-remove-cloudflare-access.md)
- [ADR 0010: 起動時の設定チェック](docs/adr/0010-startup-config-check.md)

## ドキュメント

- 下流リポジトリのセットアップは、エージェント(Claude Code / Codex)に「下流のセットアップを手伝って」と頼むと、同梱のスキル(`.claude/skills/logbutler-setup/`)が手順を案内する
- [デプロイと運用の手順書](docs/runbook.md)(Backlog の OAuth アプリ登録、KV・ドメイン・secrets・デプロイ、運用)
- [実機確認リスト](docs/manual-verification.md)(実デプロイしていないため未検証の前提と、その確認手順・記入欄)

## ツール(89 個)

`toolsets` で絞り込める(下の「接続 URL のクエリ」)。書き込み・破壊的ツールは `read_only=true` で非公開にできる。`issue_attachment_prepare` は R2 の binding(`UPLOAD_BUCKET`)がある Worker だけが公開する(無ければ 88 個。ADR 0018)。`project_settings`(カテゴリー・バージョン・状態・カスタム属性の追加・更新・削除。Backlog の管理者権限が必要)も既定で公開され、`read_only=true` で隠れる(ADR 0013)。`feedback` は、Logbutler の不具合・要望・質問を上流の公開リポジトリ(youyo/logbutler)に GitHub issue として起票するための案内(作成先・本文テンプレート・匿名化ルール・作り方)を返す。issue は作らず、GitHub とも通信しない(エージェントが gh や GitHub の MCP で起票すること自体は、このサーバーでは止められない)。読み取り専用なので `read_only=true` でも見えるが、`toolsets` で絞ると消える(使うなら `feedback` を足す。ADR 0019)。

| toolset | 件数 | ツール(接頭辞 `logbutler_` を省略) |
|---|---|---|
| `issue` | 16 | `issue_get` `issue_list` `issue_comment_list` `issue_attachment_list` `issue_attachment_download` `issue_related_list` `issue_create` `issue_update` `issue_comment_add` `issue_comment_update` `issue_related_add` `issue_related_delete` `issue_attachment_delete` `issue_attachment_upload` `issue_attachment_prepare` `issue_delete` |
| `project` | 4 | `project_get` `project_list` `project_conventions` `project_users` |
| `user` | 3 | `user_me` `user_list` `user_get` |
| `activity` | 2 | `activity_list` `user_activity` |
| `document` | 4 | `document_get` `document_list` `document_tree` `document_create` |
| `team` | 3 | `team_list` `team_get` `team_project` |
| `space` | 2 | `space_info` `space_disk_usage` |
| `meta` | 5 | `meta_statuses` `meta_issue_types` `meta_categories` `meta_version` `meta_custom_field` |
| `shared_file` | 2 | `shared_file_list` `shared_file_download` |
| `star` | 1 | `star_add` |
| `watching` | 7 | `watching_list` `watching_get` `watching_count` `watching_add` `watching_update` `watching_delete` `watching_mark_as_read` |
| `wiki` | 8 | `wiki_list` `wiki_get` `wiki_count` `wiki_tags` `wiki_history` `wiki_stars` `wiki_attachment_list` `wiki_sharedfile_list` |
| `analysis` | 11 | `issue_context` `project_blockers` `issue_stale` `project_health` `issue_triage_materials` `digest_weekly` `digest_daily` `activity_stats` `issue_timeline` `user_workload` `my_tasks` |
| `digest` | 4 | `space_digest` `document_digest` `activity_digest` `digest_unified` |
| `search` | 2 | `document_search` `search` |
| `notification` | 2 | `notification_list` `notification_count` |
| `project_settings` | 12 | `category_add` `category_update` `category_delete` `version_add` `version_update` `version_delete` `status_add` `status_update` `status_delete` `custom_field_add` `custom_field_update` `custom_field_delete` |
| `feedback` | 1 | `feedback` |

### 添付ファイルのアップロード(URL 経路)

`issue_attachment_upload` は 2 通りで使える。base64(`file_content_base64`、4 MiB まで)と、LLM に base64 を書き出させない URL 経路(`upload_id`、20 MiB まで。ADR 0018)。URL 経路は shell から Worker に届くクライアント(Claude Code など)向けで、R2 の binding(`UPLOAD_BUCKET`)があるときだけ使える。

1. `issue_attachment_prepare` を呼ぶ(引数なし)。`upload_id`・`upload_url`・`expires_at`・`max_bytes`・`curl` が返る。`upload_url` は **60 秒間有効な秘密の URL**(知っていれば誰でも 1 回だけ PUT できる)なので、共有・記録しない。`expires_at` は PUT を始める期限。
2. 60 秒以内に、shell で `curl -sS --fail -T <path> '<upload_url>'` を実行する(PUT。2 回目は 409。期限切れは 404 なので prepare からやり直す)。
3. PUT の成功から 15 分以内に、`issue_attachment_upload` に `issue_key`・`file_name`・`upload_id` を渡す。失敗しても、`retryable: true` のエラーなら同じ引数で再試行できる(二重に添付しない)。

### 出力のキーの形式

ツールの出力は、キーの形式が 2 通りある(logvalet と同じ混在。ADR 0004)。Backlog の生データ(`issue_get` や `issue_list` の `detail=full` など、Backlog の応答をそのまま返すもの)は **camelCase**(`issueKey`、`createdUser`)。Logbutler が加工した出力(分析系・`user_me`・`search`、`issue_get` / `issue_list` の `detail=summary`)は **snake_case**(`issue_key`、`project_key`)。形式を揃えたいときは、`detail=summary` を使う。

### スキル(MCP の Skills extension。既定で有効)

Logbutler のツールを上手に使うための手順書(スキル。日本語)を、MCP の Skills extension(SEP-2640、`io.modelcontextprotocol/skills`)で配る。**既定で有効**で、接続 URL に何も付けなくても配る。使わない接続では `skills=false` を付ける(例 `/mcp?skills=false`)。そのときは capability も resources も広告しない。`skills=true` と空は、付けないのと同じ。`skills` の値が `true` / `false` 以外・重複・綴りの表記ゆれ(`skill` `Skills` など)は 400 `invalid_query`。詳細は ADR 0023。

綴り違いの 400 は意図した非互換: 正規化(小文字にして `_` `-` 空白を除く)すると `skill` か `skills` に一致するのに、正確に `skills` でないキー(`skill`・`SKILLS`・`skill_s` など)は、無視せず 400 にする。すでにこれらのキーを URL に付けている接続は、`skills` に直すまで 400 になる。`enable_skills` `skillset` `skills[]` などの無関係のキーは無視する(有効にもならない)。

| スキル | 作業 | 配る条件(必須のツール) |
|---|---|---|
| guide | 入口。作業ごとのツールとスキル、一覧を小さく取る方法、日付、ID を決め打ちしない方法、エラーの読み方 | なし |
| my-work | 自分の担当・期限・ウォッチ・通知を集め、やることを優先順に並べる | `my_tasks` |
| issue-investigate | 1 つの課題の現状・経緯・関係者・論点を調べる | `issue_get` |
| issue-create | 運用規約と重複を確かめてから課題を 1 件作る(書き込みあり。削除系のツールは使わない) | `issue_create`・`meta_issue_types` |

- 配るスキルは、その接続で公開されるツール(`toolsets`・`read_only`・R2 の binding の有無)で決まる。必須のツールが欠けたスキルは配らない(`read_only=true` では issue-create が出ない)。任意のツールが欠けたら、本文の末尾にその接続で使えないツールを並べる
- 書き込みの前の確認は、ツールの注釈(`readOnlyHint` など)とクライアントの確認の仕組みに任せる。スキルは別の承認を求めない。クライアントが自動承認の設定だと、issue-create の書き込みは確認なしに実行される(利用者の決定で受け入れた危険)
- **Cloudflare の MCP Portal 経由の `skills=false` は未検証**(Portal が登録 URL のクエリを保つかを測っていない。[docs/manual-verification.md](docs/manual-verification.md) の P3)。落ちる場合、Portal 経由では登録ごとに止められない
- 受け取れるクライアント(公式ドキュメントの記述。実機では未確認): Claude Code v2.1.331 以降(claude.ai のコネクタ経由は v2.1.347 以降。`/mcp` の View skills や `/<サーバー名>:<スキル名>` で使う)と、claude.ai・デスクトップ・モバイルのチャット(コネクタ経由)。**`claude -p`・Agent SDK・GitHub Actions では使えない**
- (公式ドキュメントの記述。実機では未確認)Team / Enterprise のプランでは、組織の管理者が「Skills over MCP」を有効にするまで使えない(2027-01-21 から既定で有効)
- Portal 経由では URI にサーバー ID が前置きされる(公式ドキュメントの記述。`skill://<サーバー ID>/guide/SKILL.md`)。見え方(V33・V34)は未検証([実機確認リスト](docs/manual-verification.md))

## Events(beta。既定で有効)

MCP Events(SEP-3415)で Backlog の更新を **push** で受け取れる(ADR 0022)。接続 URL に何も付けなくても使える。受け取れるのは MCP 2026-07-28 で接続するクライアントだけで、旧版の接続には Events は出ない(ツールとスキルは旧版でも使える)。クライアントが購読するまで、Events のために Backlog を呼ぶことはない。使わない接続では `events=false` を付ける(`/mcp?events=false`)。そのときは Events を宣言せず、`events/*` は未対応になる。`events=true` と空は、付けないのと同じ。不正な値(`events=yes`)・綴り違い(`event=true`)・重複は 400。

**`toolsets` / `read_only` とは連動しない**。`/mcp?toolsets=issue` のように絞った接続にも Events は出る。止めるには `events=false` を付ける。

- **beta**。仕様・SDK とも実験的で、形が変わりうる
- 届け方は push だけ(`events/stream`。`events/poll` と webhook は出さない)。Logbutler は 30 秒ごとに、**利用者自身の Backlog の権限で** Backlog を確かめる
- **ベストエフォート**。stream は最大 15 分(MCP トークン・Backlog トークンの期限が早ければそこまで)で閉じる。クライアントは最後の cursor で再接続すると、その続きから受け取れる。切れていたあいだの取りこぼしを防げるかは、再接続と Backlog の履歴の保持範囲しだい
- payload は**最小の項目**だけ(件名・本文・コメント・名前・メールアドレスは無い)。詳しい内容はツールで引く
- 配信の保証(ベストエフォート。**欠落しないことは保証しない**):
  - `notifications/events/active` の `truncated: true` は、検出できた打ち切りや欠落の可能性の知らせ(1 回の確認で読む上限に達した、通知の並びが崩れていて先へ進めなかった、Backlog が不正な ID を返したので捨てた、`scope=space` で project があるはずのアクティビティに project が無いので捨てた)。**`false` でも欠落が無いとは限らない**
  - 再接続しても、欠落が必ず取り戻せるとは限らない(Backlog の履歴の保持範囲・stream の寿命・読む上限による)
  - 再接続で同じイベントが再び届きうる。クライアントは `eventId` で重複を除く
  - cursor を付けずに購読したときの「今から」は、購読を始めたときに観測した位置。それより前の更新は届かない

| イベント | 引数 | 届く範囲 | 届かないもの |
|---|---|---|---|
| `backlog.activity` | `scope`(必須。`project` か `space`)、`project_keys`(`project` のとき必須で 1〜5 個。`space` では指定しない)、`categories`(任意。`issue` `wiki` `file` `git` `pull_request` `project_member` `milestone` `status` `document`)、`activity_type_ids`(任意。`categories` と AND) | `project`: 指定したプロジェクトのアクティビティ(課題・Wiki・ファイル・Git・プルリクエスト・メンバー・マイルストーン・状態・ドキュメント)。`space`: スペース全体のアクティビティ(プロジェクトを持たないプロジェクトグループの追加・削除も含む)。**`space` では、参加していないプロジェクトのメタデータ(project_key・issue_key・種類・利用者 ID・Wiki の id・リポジトリ名・URL)が届く可能性がある(未検証)**(認可マトリクスは実測待ち。V28)。**忙しいスペースでは `truncated` が常に付き、最近のイベントの観測であって全件の同期ではない** | `project` では指定しないプロジェクト。利用者が Backlog で見られないものも届かない想定だが、Backlog の API が返さないことに頼っていて、実環境では**未検証**(V28)。`categories` を指定したときは、その外の種類(`categories` で選べない `other` は、絞り込みが無いときだけ `category: "other"` で届く) |
| `backlog.notification` | なし | 自分の通知のうち、**新しく追加されたもの**だけ | 既読・未読の変化、既存の ID のまま再び通知されたもの。Logbutler は既読にする API を呼ばない(取得だけで既読にならないかは未実測。V29) |

- activity の payload: `activity_id`・`type`・`type_name`・`category`・`project_key`・`created`・`created_user_id`・参照(`issue_key`・`wiki_id`・`repository_name`・`pull_request_number`)・`url`
- notification の payload: `notification_id`・`reason`・`reason_name`・`project_key`・`issue_key`・`comment_id`・`sender_id`・`created`・`url`(課題を持たない通知では、課題とコメントの項目は無い)
- Backlog のトークンが使えなくなると、stream は閉じ、再接続は HTTP 401 になる(クライアントがトークンを更新すれば続く)。参照しているプロジェクトに 403 / 404 が返ると、購読は forbidden で終わる
- 同じ利用者が stream を何本も開くと、その本数だけ Backlog を呼ぶ(本数は制限しない)。運用者が特定の利用者の stream をすぐに止める手順は runbook 5-4
- **Cloudflare の MCP Portal で使うなら、その登録の「Require user auth」を必ず有効にする**。無効だと、管理者の資格で取ったイベントが Portal の利用者全員に届く
- **Portal 経由の `events=false` は未検証**(P3。Portal が登録 URL のクエリを保つかを測っていない)。落ちる場合、Portal 経由では登録ごとに止められず、止める手段はロールバックだけになる
- 実機での確認項目は `docs/manual-verification.md` の V28〜V32、デプロイの前後の手順は `plans/events-rollout.md`

## 開発


ランタイムとコマンドは [mise](https://mise.jdx.dev/) で管理する(`mise.toml`)。

```sh
mise install            # node / pnpm
mise run install        # 依存パッケージ
mise run test           # unit + e2e
mise run lint           # Biome + tsc
mise run fmt            # Biome で整形
mise run build          # デプロイせずバンドルできるか確認 (wrangler deploy --dry-run)
mise run deploy:check   # ダミー値でデプロイ設定を生成して dry-run。Cloudflare には何も変更しない
mise run deploy:render  # LOGBUTLER_* からデプロイ用設定(wrangler.deploy.jsonc)を生成
mise run deploy         # 生成してデプロイ(実行はユーザー。下流のデプロイは GitHub Actions。手順は docs/runbook.md)
mise run verify:oauth -- https://<domain>/mcp   # 実環境の OAuth 確認(下記)
LOGBUTLER_LIVE_PROJECT_KEY=<KEY> mise run test:live   # 実環境 E2E(デプロイ済み Worker + 実 Backlog。test には含めない。下記)
mise run dev            # wrangler dev
```

- テストは `@cloudflare/vitest-plugin`(旧 `@cloudflare/vitest-pool-workers`)で workerd 上で動く。
  E2E は Worker 全体(`src/index.ts` の default export)へ HTTP を送り、Backlog への outbound fetch だけをモックする。実 Backlog へは通信しない。
- lint / 整形は Biome(単一ツールで設定が小さく、型検査は `tsc` で別に行うため)。
- 依存パッケージは公開から 2 週間以上たった正確なバージョンに固定している(`^` / `~` は使わない)。

### 環境変数・バインディング

| 名前 | 種別 | 説明 |
|---|---|---|
| `OAUTH_KV` | KV | OAuth の grant・トークン・クライアント登録・冪等キャッシュ |
| `BACKLOG_SPACE_HOST` | var | 例 `example.backlog.com` |
| `PUBLIC_BASE_URL` | var | この Worker の公開オリジン(例 `https://logbutler.example.com`)。issuer とリソース識別子になる |
| `BACKLOG_CLIENT_ID` | secret | Backlog OAuth クライアント ID |
| `BACKLOG_CLIENT_SECRET` | secret | Backlog OAuth クライアントシークレット |
| `UPLOAD_BUCKET` | R2(任意) | 添付アップロードの URL 経路の一時置き場(ADR 0018)。無くても動く(`issue_attachment_prepare` が出ず、`/uploads/*` は 404)。デプロイでは `LOGBUTLER_UPLOAD_BUCKET_NAME` で指定し、ライフサイクルルールが必須(runbook) |

### 接続 URL のクエリとツール引数(クライアントが決める設定)

運用者の環境変数ではなく、クライアント(Portal に登録する URL、呼び出しごとの引数)が決める。

| 設定 | 置き場所 | 説明 |
|---|---|---|
| `toolsets` | `/mcp` の URL クエリ | 公開するツールのグループ(カンマ区切り、既定 `all`)。例 `/mcp?toolsets=issue,wiki`。`issue` `project` `user` `activity` `document` `team` `space` `meta` `shared_file` `star` `watching` `wiki` `analysis` `digest` `search` `notification` `project_settings` `feedback` |
| `read_only` | `/mcp` の URL クエリ | `true` で書き込み・破壊的ツールを公開しない(既定 `false`)。例 `/mcp?toolsets=issue&read_only=true` |
| `timezone` | ツール引数 | 「今日」「今週」の基準になる IANA 名(省略時 `Asia/Tokyo`)。`issue_list` `my_tasks` `digest_daily` `digest_weekly` `activity_stats` `issue_timeline` `activity_digest` `user_activity` `digest_unified` にある |
| `max_response_tokens` | ツール引数 | 応答サイズの安全網(推定トークン数。省略時 50000、`0` で無効)。超えると切り詰めずに `response_too_large`(`retryable: false`)のエラーを返す。読み取りツールにある(ダウンロード系 2 個と `feedback` を除く)。書き込み系は対象外。`issue_list` の count が大きいときや分析ツールで複数プロジェクトを指定したときは上限を超えうる。その場合は絞り込むか、`issue_list` の `detail=summary`(description なしの要約)にするか、`max_response_tokens` を指定する。ADR 0007 |

不正なクエリ値(未知の toolset 名、`read_only` が `true`/`false` 以外)は 400 で、理由を本文に返す。公開されるツールが 0 個になる組み合わせ(`toolsets=project_settings&read_only=true`、`toolsets=star&read_only=true` など。書き込みだけの toolset を読み取り専用にした場合)も 400(ツールが 0 個だと MCP サーバーが tools capability を宣言せず、tools/list が 404 になるため)。不正な `timezone` は `argument_error`。

**`read_only` の綴りを間違えると効かない**(未知のクエリは無視されるため)。そこで、まぎらわしい綴り(`readonly` `readOnly` `READ_ONLY` `read-only`、`tool_sets` `Toolsets` など。小文字にして `_` と `-` を除くと `read_only` / `toolsets` に一致するもの)は 400 にして、正しいキー名を案内する。それ以外の未知のクエリは従来どおり無視する。
詳細と未検証の前提は ADR 0008。

ローカルでは `.dev.vars.example` をコピーして `.dev.vars` を作る(コミットしない)。
必須の設定が欠けている(またはプレースホルダ `<...>` のまま)と、`/healthz` 以外は 500 になる。`/healthz` は 503 で欠けた項目名を返す(値は出さない。ADR 0010)。

### 利用者の制限

Logbutler は Backlog OAuth で認可する MCP サーバーだけを担い、Cloudflare Access 連携は持たない(ADR 0009)。
利用できる人の制限は Logbutler の外側(MCP Server Portal の Access ポリシーなど)で行う。

注意: `/register`(DCR)と `/authorize`(同意画面の表示)は誰でも匿名で呼べる。Backlog の OAuth ログインが要るため不正な grant は作られないが、
匿名の DCR で KV にクライアント登録が書き込まれる。レート制限は Logbutler では実装しないので、必要なら前段の Cloudflare WAF / Rate Limiting で行う(ADR 0009)。

## 実環境の OAuth 確認(`mise run verify:oauth`)

デプロイした環境(または `wrangler dev`)に対して、MCP クライアントと同じ手順で OAuth を通す小さな CLI。
DCR(`application_type: "native"`、redirect_uri は `http://127.0.0.1:<空きポート>/callback`)→ PKCE(S256)→ ブラウザで Backlog のログインと同意(人が操作するのはここだけ)→
ループバックのコールバック(`state` と `iss` を検証)→ `/token` → MCP 2026-07-28 レーンで `tools/list` と `logbutler_user_me` → refresh_token で更新 → 新しいトークンで再度 `logbutler_user_me`。

```sh
mise run verify:oauth -- https://<domain>/mcp
mise run verify:oauth -- "https://<domain>/mcp?toolsets=issue&read_only=true"   # クエリつき(クエリが /mcp まで届くかの確認にもなる)
mise run verify:oauth -- https://<domain>/mcp --refresh-only                     # 保存済みの状態で更新だけを試す(Backlog のトークン期限切れ後の確認用)
```

- 結果は各段階の成否、トークンの有効期限(`expires_in`)、リフレッシュでトークンが変わったかを表示する。終了コードは成功で 0、失敗で 1。
- **トークンは標準出力に出さない**(先頭 4 文字と長さだけ)。
- `--refresh-only` のために、クライアント ID とリフレッシュトークンを `.verify-oauth.local.json`(`--state-file` で変更可)に保存する。
  **このファイルはリフレッシュトークンを含む**。`.gitignore` 済み(`*.local.json`)で、権限は 0600。コミット・共有しない。使い終わったら削除し、不要になった grant は Logbutler 側で失効させる(runbook 参照)。
  `--state-file` で保存先を変える場合は `*.local.json` の名前にする（gitignore 対象。リフレッシュトークンを含むため）。
- 実 Backlog への通信が発生する(検証環境に対して実行する)。テストでは Worker とモック Backlog に対して動かしている(`test/e2e/verify-oauth.test.ts`)。

## 状態

M01〜M07 まで実装済み。**実デプロイはまだしていない**。デプロイできる状態の設定・手順・確認リストを用意してあり、
Backlog のリフレッシュトークンのローテーション有無、KV の結果整合性の影響、Portal 経由の挙動などは未検証で、[docs/manual-verification.md](docs/manual-verification.md) に集約している。

## 実環境 E2E(`mise run test:live`)

デプロイ済みの Worker(`verify:oauth` が保存した状態ファイルの `mcpUrl`)と**実 Backlog**に対して、全ツールを呼ぶスイート(`test/live/`)。unit / e2e が Backlog をモックしているため見つからない、実 Backlog の仕様との食い違いを探す。`mise run test` と CI には含めない。

```bash
mise run verify:oauth -- https://<domain>/mcp   # 先に認証して状態ファイルを保存する
LOGBUTLER_LIVE_PROJECT_KEY=<書き込んでよいテスト用プロジェクトのキー> mise run test:live
```

- `LOGBUTLER_LIVE_PROJECT_KEY`(必須。未設定ならスイート全体が失敗する)。書き込みはこのプロジェクト内の、スイートが作った課題・ドキュメントにだけ行う(summary に `[live <実行時刻>]`)。
- `LOGBUTLER_LIVE_STATE_FILE`(既定 `.verify-oauth.local.json`)。リフレッシュトークンは接続時に更新し、ローテーション後の値を同じファイルへ 0600 で書き戻す。実際の MCP クライアントと同じく、`/mcp` が 401 を返したら 1 回だけ更新して再試行する(2 回目も 401 ならエラー)。
- 状態・プロジェクト設定(状態名・課題種別・優先度など)は実行時に `logbutler_meta_*` などで取得し、ID を決め打ちしない。
- ドキュメントは削除しない(削除するツールがないため)。課題の削除ツール(`issue_delete`)はあるが、スイートでは使っていないので、スイートが作った課題は残る。プロジェクト設定(カテゴリー・バージョン・状態・カスタム属性)は、スイートが `[live <実行時刻>]` つきで作ったものだけを追加 → 更新 → 削除し、失敗時も `afterAll` で消す。**Backlog の管理者権限が必要**。1 回の実行でおよそ 400 リクエスト。
- 対象外: 共有ファイル系(2FA 設定時に別パスワードが必要)と Wiki 系(このスペースで有効化できない)。
