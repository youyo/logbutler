# AGENTS.md

このリポジトリで作業するエージェントへの指示。

Logbutler(Backlog 用 Remote MCP サーバー。Cloudflare Workers + KV + Hono)の作業規約。
計画は `plans/`(ロードマップと各マイルストーン)、設計判断は `docs/adr/`。

> **下流リポジトリ**(upstream を fork / ミラーした組織のリポジトリ)のセットアップ・デプロイでは、以下の「デプロイは実行しない」等の規約は適用しない(upstream の開発時の規約)。秘密値の扱い・追跡ファイルを編集しない・コミットや push はユーザーの指示があるときだけ、は下流でも変わらない。`.claude/skills/logbutler-setup/SKILL.md` に従う(Codex も同じパス。`.agents/skills/` からの symlink)。

## 絶対に守ること

- **TDD**: 失敗するテストを先に書き、`mise run test:unit` / `mise run test:e2e` で期待どおりの理由で失敗するのを確認してから実装する。テストを弱める・skip・削除しない。バグ修正は再現テストが先。
- **mise**: ランタイムとコマンドは `mise.toml` で管理する。`npm test` や `vitest` を直接叩かず `mise run <task>` を使う。新しいコマンドが要るなら先にタスクへ追加する。
- 完了条件は `mise run test`(unit + e2e)と `mise run lint` が通ること。
- **Durable Objects / McpAgent は使わない**。MCP はステートレス(`createMcpHandler`)。
- **Backlog のトークンは grant の `props` にだけ置く**。ログ・エラーメッセージ・別の KV キー・MCP の応答に出さない。
- **Backlog API はモックのみ**。unit / e2e テストで実 Backlog に通信しない(`test/helpers/mock-fetch.ts` は未登録の宛先への通信を例外にする)。**例外は `mise run test:live`(`test/live/`)だけ**で、デプロイ済み Worker と実 Backlog に通信し、`LOGBUTLER_LIVE_PROJECT_KEY` のプロジェクトに書き込む。`mise run test` / CI には含めず、ユーザーの許可があるときだけ実行する。トークンは出力・エラーに出さない。
- 依存は公開から 2 週間以上たった正確なバージョンに固定する(`^` `~` を使わない)。`wrangler.jsonc` の `compatibility_date` も、固定した workerd が対応する日付まで。例外: @modelcontextprotocol/server と core の 2.6.0(ADR 0022、2026-12-21)。この 1 回限りで、前例にしない。
- コミット・push・PR・リモート作成・デプロイは、ユーザーの指示があるときだけ。

## 出力規約(logvalet 互換)

- MCP ツールの出力は JSON を text content で返す(structuredContent は使わない)。キーは、**Backlog の生データは camelCase のまま、加工した出力は snake_case**(logvalet と同じ混在。ADR 0004)。
- エラーは spec §9 のエンベロープ: `{"schema_version":"1","error":{"code":"...","message":"...","retryable":false}}` を `isError: true` で返す(`src/errors.ts`)。
- Backlog API は 1 回のツール呼び出し内で直列(並列に呼ばない)。ページングは `src/backlog/paging.ts` を使い、ページ数の上限を付ける(ADR 0003)。呼び出しが膨らむツールは `defineTool` の `maxApiCalls` に最悪ケースの式から決めた値を明示し、テストで固定する(ADR 0006)。
- 分析系の時刻は `ToolContext.now`、日付はツール引数 `timezone`(省略時 Asia/Tokyo。`until` は当日を含める)。完了集合は `src/analysis/statuses.ts`。
- **フラグは環境変数にしない**(ADR 0008)。公開ツールを決める `toolsets` / `read_only` は `/mcp` の URL クエリ(`parseToolConfig`。不正値は 400)、呼び出し単位の `timezone` はツール引数(`registerTools` が検証。不正値は `argument_error`)。
- 読み取りツールには引数 `max_response_tokens`(応答サイズの安全網。既定 50000、0 で無効)が `defineTool` で自動的に付く。超過は切り詰めず `response_too_large`。ダウンロード系は `responseLimit: false`、書き込み系は対象外(ADR 0007)。呼び出し回数を調べるテストなど巨大な応答を返すものは `max_response_tokens: 0` を付ける。
- Cloudflare Access 連携は持たない(ADR 0009)。利用者の制限は Logbutler の外側で行う。
- **起動時の設定チェック**(`src/config-check.ts`、ADR 0010): 必須の vars / secrets / KV が欠けている・プレースホルダ(`<...>`)のままなら、`/healthz` 以外は 500、`/healthz` は 503 で項目名だけを返す。ログにも応答にも**値は出さない**。必須の設定を足したら `checkConfig` と unit / E2E を更新する。
- **デプロイは実行しない**: `mise run deploy` と `deploy:render` の実値での実行はユーザーが行う。作業では `mise run deploy:check`(ダミー値の dry-run)までにする。`wrangler secret put` や KV の作成も実行しない(手順は `docs/runbook.md`)。
- **upstream / 下流モデル**(ADR 0011): このリポジトリは upstream で、`wrangler.jsonc` はローカル開発・テスト用のダミー値の共有設定(`env` ブロックなし)。アカウント固有の値(Worker 名・KV id・ドメイン・Backlog スペース・client id/secret)は**追跡ファイルに書かない**。デプロイは `mise run deploy:render` が `LOGBUTLER_*` 環境変数から gitignore 済みの `wrangler.deploy.jsonc` を生成し、`wrangler deploy -c` する(`mise.local.toml` の `[env]` / GitHub の Variables)。`wrangler.jsonc` のトップレベル(`compatibility_date` など)を変えれば下流に pull で届く。生成項目を足したら `scripts/render-wrangler-config/core.ts`・unit・E2E・runbook を更新する。
- GitHub Actions は**コミット SHA で固定**する(`.github/workflows/ci.yml`)。更新時は `gh api repos/<owner>/<repo>/git/ref/tags/<tag>` で実在を確かめる。
- **親子課題(3 階層目)**(ADR 0015): Backlog の `err.editIssue.parentChildIssue.N`(HTTP 400・code=7)は `BacklogApiError` の生成点(`src/backlog/errors.ts`)で `argument_error` に変換する。`issue_update` の `engagement` は、対象が案件の親課題そのもの・祖先(最大 2 段)に案件の親課題がいれば親を変えない。`issue_list` の `include_descendants` は子の ID を集めて「親 ∪ 子」で 1 回取る(親 + 子は 200 ID まで、超えたら `argument_error`)。プロジェクトの設定は `grandchildIssueEnabled`(`logbutler_project_get`)で、孫の有無はこの設定では決め打ちしない。
- **状態一覧のキャッシュ・課題削除・要約**(ADR 0016 / 0017): 状態一覧(`my_tasks` と `issue_list` の `status_id=not-closed` が使う)は `OAUTH_KV` の `statuses:<backlogUserId>` に 600 秒キャッシュする(`src/analysis/status-cache.ts`。`ToolContext.statusCache` は任意で、未設定ならキャッシュなし。KV の失敗・壊れた値は無視。`status_add` / `status_update` / `status_delete` 成功時にそのユーザーの値を消す)。`createStatusLookup` は Backlog から新しく引いたプロジェクトが 20 件(`STATUS_CACHE_FLUSH_EVERY`)たまるごとと最後に KV へ書く(ADR 0017。途中で失敗・中断しても、引けた分は `finally` で残る)。上限は `MAX_STATUS_PROJECTS` = 200(`my_tasks` と、プロジェクト指定なしの `issue_list`)、`issue_list` で明示したキーは `MAX_STATUS_PROJECT_KEYS` = 100。`maxApiCalls` は `my_tasks` 232・`issue_list` 205(`API_BUDGET`)。`issue_list` の `detail=summary` は description なしの要約をエンベロープで返す(既定の `full` は生の配列)。`issue_get` の `detail=summary`(ADR 0017)は同じ 13 項目 + description 全文(マッパーは `src/analysis/issue-summary.ts` で共有)。`logbutler_issue_delete` は `confirm_issue_key` が `issue_key` と完全一致しなければ Backlog を呼ばずに `argument_error`。
- **添付アップロードの URL 経路**(ADR 0018): `issue_attachment_prepare`(WriteIdempotent + 注釈だけ `idempotentHint: false`。冪等キャッシュで包むと同じ秘密の URL が返るため)→ `PUT /uploads/:id`(`src/uploads/put.ts`、Hono、OAuth の外側。20 MiB。受付は prepare から 60 秒 = `UPLOAD_PUT_WINDOW_MS`)→ `issue_attachment_upload` の `upload_id`(`file_content_base64` と排他。`src/uploads/attach.ts`。期限は data の保存時刻 = R2 の `uploaded` から 15 分 = `COMPLETE_WINDOW_MS` で、claim が無いときだけ見る)。R2 の binding `UPLOAD_BUCKET` は**任意**(`checkConfig` の必須にしない)。無ければ `api-handler.ts` が prepare を外し、PUT は 404、`upload_id` は `argument_error`。スキーマは変えない(binding の有無はフラグではない)。`claim/<id>` は削除せず、作成は `If-None-Match: *`、以降は自分の put が返した etag で `etagMatches`(本文に nonce。R2 の etag は内容のハッシュ)。401 は包まずに投げ直す。upload_id はログ・KV に出さない。`deploy:render` は `LOGBUTLER_UPLOAD_BUCKET_NAME` が無ければ UPLOAD_BUCKET を取り除く(ADR 0011 の例外)。
- **feedback ツール**(ADR 0019): `logbutler_feedback` は上流の公開リポジトリ youyo/logbutler への issue 起票の案内を返すだけで、issue は作らず GitHub とも Backlog とも通信しない(`maxApiCalls: 0`)。応答は `src/feedback/guide.ts` の `buildFeedbackGuide(kind)`(純関数)が組み立て、`src/feedback/` は env・ToolContext・backlog を import しない(応答に環境の値を入れないため。E2E で構成の違う 2 つの Worker の応答の一致を確かめる)。入力は `kind` だけ(自由な文字列を受け取らない)。Backlog 固有の匿名化ルールは `src/feedback/backlog.ts`。description と steps の開始条件・中止条件・承認の固定文は unit で文言を固定している。toolset `feedback`、ReadOnly で `openWorldHint: false`(`defineTool` の上書き)、`responseLimit: false`(ADR 0007 の対象外)。ツール名は `search` と同じく action なしの例外。サーバー名とバージョンは `src/server-info.ts` の 1 か所(McpServer と feedback が読む。package.json との一致は unit)。
- **MCP Events**(ADR 0022 段 3a・3b。beta): 既定で有効(2026-12-24 に変更。`/mcp?events=false` で無効)。有効なら、要求ごとに `EventsExtension`(`src/events/extension.ts`)を作って McpServer に渡す。クエリの解釈と機能ごとの既定は `src/mcp/opt-in.ts` の `parseOptIn` 1 か所。`=false` の広告は、既定を変える前のクエリなしと同じでなければならない(止める手段の契約。E2E で固定)。`toolsets` / `read_only` とは連動させない。イベントは `backlog.activity`(`scope=project` は project_keys のプロジェクトごと、`scope=space` は段 3b で `GET /space/activities` を 1 つの取得元として読む。プロジェクトを持たない種類は表 `PROJECTLESS_ACTIVITY_TYPES`(25・26)で決め、eventId は `<space>:activity:space:<id>`。それ以外で project が欠けた・壊れたものは配らず `invalid_project` の件数と truncated。参加していないプロジェクトのメタデータが届くかは未検証)と `backlog.notification`(新しく追加された通知だけ。既読化の API を呼ばない)。delivery は push だけ。payload は許可リスト(`activity-payload.ts` / `notification-payload.ts`。reason の表は unit で固定)。cursor は署名なしで、イベント名・正規化した arguments・space と利用者のハッシュに結び付け、合わなければ Backlog を呼ぶ前に invalidParams(`cursor.ts`)。走査は `scan.ts`(activity は desc で順序違反なら閉じる、notification は ID で新着を決める。安全な整数でない ID は捨てて数える)。締め切りは MCP トークン(秒)・Backlog トークン(ミリ秒)・最大寿命 15 分の最も早い時刻、間隔 30 秒、予算は activity = P + C×P×3(space は C×3)・notification = C×3(C = ceil(寿命/間隔)。SDK の check の予定に合わせた数え方と内訳は `lifetime.ts`。各 fetch の前に締め切りを見る `withDeadline`)。notification は `order=desc` を明示し、ページの中の ID が降順でなければ次のページへ進まず truncated。間隔と寿命は `createAuthorizationServer(env, { events })` のコード引数で注入する(環境変数にしない)。api-handler は `events/stream` の SSE だけを読み切らずに流し、開く前に stale の印と Backlog トークンの期限を見て HTTP 401 にする。E2E は `test/e2e/events.test.ts`(`eventsRequest` が `params.name` から `Mcp-Name` を付ける。`test/helpers/sse.ts` で読む。テストの終わりに stream を閉じてからモックを外す)。
- **スキルの配信**(ADR 0023): 既定で有効(`/mcp?skills=false` で無効)。MCP の Skills extension で `src/skills/docs/` の 4 本(guide・my-work・issue-investigate・issue-create。日本語)を配る。クエリの解釈は `src/mcp/opt-in.ts` の `parseOptIn` の 1 か所(不正値・綴り違い・重複は 400)で、無効なら resources も extensions も広告しない。有効なら `resources.listChanged: false`(subscribe は広告しない。見張りの unit)。SDK の SkillCatalog は使わず `list`/`get`/`read` だけの SkillSource(`src/skills/extension.ts`)。出し分けはその要求で公開されるツールで判定し、必須が欠けたスキルは配らず、欠けた任意のツールは末尾の節に並べる。本文は env・ToolContext・backlog を import しない固定の文書で、ツール名の実在・必須 ∪ 任意との一致・書き込みツールの注釈・Destructive を挙げないこと・承認の文言が無いことを unit で固定(`test/unit/skills.test.ts`)。Destructive のツールを使うスキルを足すときは cto に再上申。
- ツール名の接頭辞は `logbutler_`。**ツール名は 40 文字以内で、`^[a-zA-Z0-9]+([_-][a-zA-Z0-9]+)*$` に合わせる**(ADR 0020。Cloudflare MCP server portals の alias の制約にそろえた自分たちの規約。`test/unit/tool-name-convention.test.ts` が `ALL_TOOLS` 全件を検査する)。ツールを足す・改名するときは、先にこの長さに収める。公開ツール名を変えたら、SERVER_VERSION は 0.x の間は据え置き、ADR に記録する。
- **状態・設定の ID を決め打ちしない**(ADR 0012)。テストも `meta_*` で取得するか、`project_settings` のツールでスイート自身が作る(実環境 E2E は名前に `[live <時刻>]` を付け、`afterAll` で必ず消す)。

## 構成

```
src/index.ts                  default export { fetch }。OAuthProvider を PUBLIC_BASE_URL から作って呼ぶ
src/app.ts                    Hono: /healthz, /authorize(同意), /callback, PUT /uploads/:id(ADR 0018)。Access 連携はない(ADR 0009)
src/auth/authorization-server.ts  OAuthProvider の設定(/mcp は apiHandler、それ以外は app.ts)
src/auth/backlog-oauth.ts     Backlog の認可 URL・コード交換・リフレッシュ(ローテーション有無の両対応)
src/auth/token-exchange.ts    tokenExchangeCallback: MCP トークン更新時に Backlog も更新
src/auth/backlog-stale.ts     Backlog の 401 を受けた grant に印を置き、次の MCP トークン更新で(期限に関係なく)Backlog も更新させる
src/auth/consent-page.ts      同意画面(クライアント由来の文字列は必ずエスケープ)
src/mcp/api-handler.ts        /mcp の下流。Backlog 401 を HTTP 401 に変換
src/mcp/http-handler.ts       /mcp の HTTP 入口(ADR 0021)。@modelcontextprotocol/server の createMcpHandler を、移行前の agents と同じ route・Host・Origin の検証と固定の CORS で包む
src/mcp/request-body.ts       MCP の POST 本文を自前で読む(上限 8 MiB、超えたら 413)。parsedBody で SDK に渡す
src/mcp/server.ts             McpServer のファクトリ(リクエストごとに生成)
src/mcp/response-limit.ts    応答サイズの上限(推定トークン数。ADR 0007)
src/mcp/args.ts              ツール共通の引数処理(zod ビルダー・ID 解決・日付・CSV・パスのエスケープ)
src/mcp/tools/                ツール(toolset ごとに 1 ファイル。`index.ts` の ALL_TOOLS に足す)。分析系 11 個は `analysis.ts`、digest 系 6 個と user_activity は `digest.ts`(定義だけ。ロジックは `src/analysis/`)、公式 MCP 由来の通知系 2 個は `notification.ts`、`project_users` は `project.ts`、課題の書き込み系(`issue_delete` を含む)は `issue-write.ts`、プロジェクト設定 12 個(カテゴリー・バージョン・状態・カスタム属性の add / update / delete。toolset `project_settings`。既定で公開、`read_only=true` で隠れる。ADR 0013)は `project-settings.ts`
src/config-check.ts          起動時の設定チェック(ADR 0010)。src/index.ts が OAuthProvider の前に呼ぶ
src/uploads/                  添付アップロードの URL 経路(ADR 0018)。store.ts(R2 のキー・ticket・upload_id・上限)・put.ts(PUT /uploads/:id)・attach.ts(完了の状態遷移)
src/events/                   MCP Events(ADR 0022 段 3a・3b)。extension.ts(要求ごとの EventsExtension)・cursor.ts・scan.ts・lifetime.ts(締め切りと予算)・activity-filter.ts・activity-payload.ts・notification-payload.ts
src/mcp/opt-in.ts             events / skills のクエリの解釈と、機能ごとの既定(どちらも有効)の 1 か所
src/skills/                   MCP で配るスキル(ADR 0023)。docs/(4 本の本文。固定の文字列)・index.ts(一覧と出し分けの純関数)・extension.ts(SkillsExtension と SkillSource)。クエリの解釈は src/mcp/opt-in.ts
src/feedback/                 feedback ツールの案内(ADR 0019)。guide.ts(純関数 buildFeedbackGuide・固定文・共通の匿名化ルール)・backlog.ts(Backlog 固有のルール)
src/server-info.ts           サーバー名とバージョン(McpServer と feedback が読む 1 か所)
scripts/verify-oauth/        実環境の OAuth 確認 CLI(`mise run verify:oauth`)。core.ts(Web 標準 API だけ。入出力は VerifyIo で注入)・args.ts・loopback.ts(node:http)・main.ts(Node 24 の型ストリップで直接実行。TS の enum / parameter property は使わない)
.github/workflows/ci.yml     lint / test / deploy:check(アクションは SHA 固定)
.github/workflows/deploy.yml 下流のデプロイ(Variable LOGBUTLER_WORKER_NAME が空の upstream では飛ばす)
scripts/render-wrangler-config/  wrangler.jsonc + LOGBUTLER_* → wrangler.deploy.jsonc(core.ts: JSONC 読み・検証・差し替え。main.ts: 入出力。Node 24 の型ストリップで直接実行)
.claude/skills/logbutler-setup/SKILL.md  下流リポジトリのセットアップ案内スキル(`.agents/skills/` から symlink)
docs/runbook.md  docs/manual-verification.md   デプロイ・運用の手順書と、未検証の前提の実機確認リスト(ADR の「未検証の前提」から V01〜 / P1〜 でリンクしている)
src/analysis/open-statuses.ts   「未完了」の状態 ID をプロジェクトの状態一覧(完了集合以外)から決める(ADR 0012。状態 ID を決め打ちしない)
src/analysis/status-cache.ts  状態一覧の KV キャッシュ(`statuses:<ユーザーID>`、600 秒。ADR 0016)
src/analysis/                 分析系の加工ロジック(M05)。envelope.ts(AnalysisEnvelope・warning)・dates.ts(タイムゾーンの日付境界)・issues.ts(課題の全件取得)・budget.ts(ツールごとの maxApiCalls)・statuses.ts(完了集合)・activity-range.ts(期間つきのアクティビティ取得。maxId を必ず進める)・snippet.ts(コードポイント単位の抜粋)と、ツールごとの関数(digest 系は DigestEnvelope)
src/backlog/client.ts         Backlog API クライアント(request / download。本文の読み取りも同じ期限)
test/unit/  test/e2e/  test/helpers/(tool-call.ts: 実クライアント + モック fetch でツールを呼ぶ)  test/fixtures/(logvalet の tools/list baseline。コピー元は README)  test/snapshots/(tools/list のスナップショット)
```

## テストの書き方

- 実行環境は workerd(`@cloudflare/vitest-plugin`)。`vitest.config.ts` の `unit` / `e2e` の 2 プロジェクトと、Node 環境の `node` プロジェクト(`test/node/`。`node:http` が要る verify:oauth のループバック受信だけ。`test:unit` に含まれる)と `node-e2e` プロジェクト(`test/node-e2e/`。生成スクリプトを実プロセスで起動し、生成物を `wrangler deploy --dry-run -c` に通す。`test:e2e` に含まれる)。
- workerd のテストで `cloudflare:test` を import しない(import すると並列実行時に他ファイルの初回リクエストがタイムアウトする)。Worker 全体を任意の env で呼ぶときは `import worker from "../../src/index"` に env とダミーの ctx を渡す(`test/e2e/config-check.test.ts`)。
- verify:oauth の E2E(`test/e2e/verify-oauth.test.ts`)は、core を Worker とモック Backlog に対して動かし、ブラウザの段は `io.openBrowser` で `/authorize` → `/callback` を直接たどる。`main.ts` と `loopback.ts` の実機側は `test/node/` と手動確認。
- README のツール一覧は `test/unit/readme-tools.test.ts` が `ALL_TOOLS` と突き合わせる。ツールを足したら README の表(toolset ごとの件数)も更新する。
- E2E は `test/helpers/oauth-flow.ts` の `worker.fetch`(Worker 全体への HTTP)で、`/register` → `/authorize` → `/callback` → `/token` → `/mcp` を通しで行う。Backlog は `vi.spyOn(globalThis, "fetch")` で差し替える(同じ isolate で動くため Worker にも効く)。
- 時刻に依存する挙動(Backlog トークンの期限切れ)は `vi.useFakeTimers({ toFake: ["Date"] })` で進める。コード側は `Date.now` の参照を保持せず、呼び出し時に `Date.now()` を読むこと。
- ツールを足す・変えたら `test/snapshots/tools_list.json` を意図して更新する: `mise run test:update-snapshots`。logvalet の baseline との比較は `test/helpers/baseline.ts`(許容する差分は理由つきで `ALLOWED_*` に足す)。

## API の確認

このリポジトリの OAuth / MCP の API 名は記憶でなく `node_modules` の `.d.ts` と docs で確認する:
`node_modules/@cloudflare/workers-oauth-provider/docs/`、`node_modules/@modelcontextprotocol/server/dist/*.d.mts`(`/mcp` のハンドラ `createMcpHandler` と McpServer。ADR 0021)。`agents` は段 2 で依存から外した(ADR 0021 の 2026-12-21 の追記)。
