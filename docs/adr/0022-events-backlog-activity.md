# ADR 0022: Backlog のアクティビティを MCP Events で push する(beta のまま本番に入れる)

- 注: 既定は 2026-12-24 に「有効」へ変えた(末尾の追記)。本文の「既定は無効」「opt-in」は当時の記述
- 状態: 採用(2026-12-20。利用者の決定と承認、cto の決裁 第 1〜3 報が済んでいる。実装は段 3 で、未着手。実装の PR で、実装の詳細と結果をこの ADR に追記する)
- 関連: ADR 0001(DO を使わない)、ADR 0006(呼び出し回数の上限)、ADR 0008(URL クエリでの制御・MCP 2026-07-28)、ADR 0010(起動時の設定チェック)、ADR 0011(upstream / 下流)、ADR 0021(ハンドラ移行。段 1 で作る)、`plans/events-rollout.md`(下流の本番への有効化の手順)

## 背景

Cloudflare MCP server portals が、MCP Events 拡張(SEP-3415、`io.modelcontextprotocol/events`)による push 配信に対応した(2026-12-18、beta)。利用者は、Backlog のアクティビティ(課題・Wiki・ファイル・Git・PR・ドキュメントなどの更新)を、ポーリングなしで受け取りたいと考えている。

- Portal が対応するのは `events/list` と `events/stream` だけ。cursor の無いイベント種別は拒否する。upstream には MCP 2026-07-28 の Streamable HTTP が必須
- Events を含む SDK は `@modelcontextprotocol/server` 2.6.0(2026-12-17 公開、experimental)。`agents` は Events に対応していない
- Backlog の Webhook は、作成にプロジェクト管理者の権限が要る。署名が無く、1 本が全員分の内容を送る

## 利用者の決定(2026-12-20、leader 経由)

- **beta のまま本番に入れる**。cto の当初の決裁(本番は待ち、staging で 3 段の実証)とは異なる
- 実 Backlog・実 Portal での検証は、**下流の本番**で行う(upstream 用の個人の Backlog アカウントは閉鎖済み)
- Workers は Paid(workers_paid は 2026-09 から有効)
- 本番のデプロイは利用者が行う。PR のマージまでは開発側に任せる
- 下の「受け入れた危険」を承認した(2026-12-20): 既定は無効のまま main に入ること、最悪の停止時間、URL の opt-in はアクセス制御ではないこと、配ったデータは取り消せないこと

## 決定(cto 決裁 第 1〜3 報。上書きされた点は最新の決裁に従う)

### 方式
- `events/stream` の中で、Worker が**利用者本人の Backlog トークン**でアクティビティを 30 秒間隔で取得し、cursor 付きで流す(poll-driven push)
- Durable Objects・Queues・cron・Webhook の受信・KV の追加の書き込みは使わない。購読の状態は持たない(ADR 0001 を維持する)
- ext/events の check 型を使い、要求ごとに EventsExtension を作る(grant の props を closure で持たせる)

### イベントの形
- 1 種類 `backlog.activity`。description に beta と書く
- arguments
  - `project_keys`: **初期リリースでは必須**、最大 5。space モード(スペース全体)は、認可マトリクスで問題が無いと分かってから別の変更で足す
  - `categories`: 9 種(issue / wiki / file / git / pull_request / project_member / milestone / document / status)。`other` は payload のラベルだけで、選べない
  - `activity_type_ids`
  - 絞り込みは AND。空配列と、積が空になる指定は `argument_error`
- payload は最小限(activity_id・type・type_name・category・project_key・created・created_user_id・参照・Backlog の URL)
  - 課題の件名・コメント・利用者名は含めない
  - 生の content は出さない
  - URL は信頼できるホストと検証済みの ID から組み立てる
  - opt-in の項目を足すなら、環境変数ではなく arguments にする

### cursor
- 署名しない。版・イベント名・正規化した arguments・取得元(プロジェクト ID)ごとの位置を持つ。不一致や壊れた値は拒否し、黙って「今から」に戻さない
- 初回(null)は「今から」。イベントが 0 件でも、null でない cursor を返す
- **取得は desc**(新しい順に取り、位置の ID 以下に届いたら止める)。ページ上限つきで、超えたら `truncated`
- eventId は `<space>:<project id>:<activity id>`
- 実行時に検査する。ID が降順でない・位置より後ろへ戻るなどの違反があれば、配らずに stream を閉じる

### 権限
- Backlog の判定に委ねる(本人のトークンで取れたものだけを配る)。共有トークンや、利用者をまたぐキャッシュは作らない
- Portal は `on_behalf = true` で繋ぐことを前提にする。false にすると、共有の資格で見えるイベントが全員に配られる
- 開く前に project key を ID に解決する。そこで 403/404 なら、SSE を開く前に返す。配信中の 403/404 は、購読全体を forbidden で終える
- 開く前に stale 印と `backlogExpiresAt` を見る。該当すれば HTTP 401 + `WWW-Authenticate` を返す。stream の中で Backlog が 401 を返したら、stale 印を書き終えてから閉じる

### 寿命・予算・ログ
- stream の締め切りは、MCP トークンの期限・Backlog トークンの期限・固定の上限時間のうち、最も早い時刻
- `checkIntervalMs` は 30000 を明示する
- 1 本の stream の最悪の呼び出し回数を式で出し、テストで固定する(ADR 0006)。上限に達したら閉じる。連続エラーにも上限を置く
- Backlog の 429 では stream を終わらせず、間隔を延ばす
- 診断ログ: stream の開始・終了理由・check の回数・Backlog の状態コード・位置が進んだか。値・本文・トークン・cursor の中身は出さない

### 有効化と停止
- `/mcp` の URL クエリ `events=true` による opt-in(既定は無効。不正値と綴り違いは 400。ADR 0008)。クエリが無ければ capability を宣言せず、`events/*` は未対応として返す
- クエリが無いときは、既存の E2E と `tools_list.json` がテスト無変更で通ること
- 応答を読み切らずにストリームで返すのは、Events が有効で、かつ `events/stream` のときだけ
- 止め方の主は「ロールバック + stream の上限時間」。サーバー側の即時停止(KV のフラグ)は入れない。Portal の URL からクエリを外すのは補助の手段
- Portal がクエリ付き URL を保持するか(manual-verification の P3)を、段 3 の着手前のゲートにする(**2026-12-23 に変更済み**。末尾の「追記(2026-12-23)」を見る)

### 進め方
- 段 1: `/mcp` を server 2.3.1 の `createMcpHandler` へ移す(ADR 0021)
- 段 2: server 2.6.x へ更新し、`agents` を外す。2.6.0 の公開日から 2 週間後に固定する(2 週間ルールの例外は作らない)
- 段 3: Events
- 段ごとに別の PR にし、下流へのデプロイも分ける

## 理由

- poll-driven push は、状態を持たずに成り立ち、権限は常に grant のトークンから来る
- B(Webhook + 共有状態)は、管理者権限・送信元を検証できない受け口・利用者ごとの仕分け・ADR 0001 の変更が要る
- `project_keys` を必須にするのは、非参加プロジェクトの内容が混ざりうる経路が space API で、事前に実測できないため
- 2 週間ルールの例外(公開直後の版の固定)はセキュリティ上の例外で、「beta のまま本番」の承認とは別物
- KV の即時停止を入れないのは、配ったデータは止めても取り消せないため。得られるのは停止時間の短縮だけで、check ごとの KV 読み取りと実行時のフラグが増える

## 受け入れた危険(利用者の決定による)

- 未検証の前提のまま main に入る(既定は無効)
- 最悪の停止時間 = ロールバックが新しい要求に反映されるまでの時間 + 残っている stream の最大寿命(固定の上限時間)。ロールバックが既存の長い接続を切るかは未確認なので、切れない前提で見積もる
- URL の opt-in は、段階的な公開のアクセス制御ではない。`events=true` を知っている利用者は自分で有効にできる。「運用者だけの期間」は協力して守る運用であって、保証ではない
- 配ったデータは、停止しても権限を失っても取り消せない。payload の最小化で範囲を抑える

## 未検証の前提(下流の本番で確かめる)

1. Portal がクエリ付き URL を保持する(P3)。Events の購読・再接続・Portal の設定更新のあとも保持される
2. activities API(project)が、非参加プロジェクト・閲覧制限つき課題・ゲストに見えないものを返さない(認可マトリクス)
3. desc + maxId で位置から再開できる。ID がプロジェクト内で単調に増える
4. workerd 上で、check 型の長い SSE が締め切りまで動く。Portal が SSE を通し、cursor で再接続し、HTTP 401 でトークンを更新する
5. Gateway の DLP が Events の経路を検査し、`dlp_blocked` のあとに再試行のループにならない
6. type 2 以外の content から、最小の項目(issue_key など)を安全に取り出せる

## 再審議の条件

- P3 でクエリが落ちる(代替を作らずに再上申する)
- 認可マトリクスで、project API が見えないものを返す(既存ツールの問題としても上申する)
- desc でも位置から再開できない、または実行時の検査が本番で頻発する
- 2.6.x で Events の API が変わる、または段 2 で既存の E2E が通らない
- 利用者が、2 週間ルールの例外か即時停止を求める
- 同じ利用者の複数の stream で、Backlog のレート制限に当たる

## 独立レビュー(rovo_consult、openai/gpt-6.1-sol。決裁とは別の意見)

- 第 1 報: 本番は待ち、限定した実証を推奨。応答の読み切り・予算・トークンのスナップショット・cursor の設計を指摘
- 第 2 報: 1 種類 + arguments と、プロジェクトごとの取得には賛成。「既存ツールと同じ露出」は取得の認可に限ると指摘。取得元ごとの位置と、payload の既定の縮小を推奨
- 第 3 報:
  - URL の opt-in は、運用者だけの期間を保証しない
  - ロールバックのあと、main への次の push で再デプロイされるのを防ぐ手順が要る
  - 停止時間の上限を具体的な値で決める
  - 実際の Events 経路で、Portal・DLP・認可・寿命を確かめることを全員への有効化の必須ゲートにする
  - これらは本 ADR の「受け入れた危険」と、runbook の有効化の手順に入れた

## 追記(2026-12-21): 段 2 で server 2.6.0 を入れた(2 週間ルールの例外)

本文の「進め方」の段 2 にある「2.6.0 の公開日から 2 週間後に固定する(2 週間ルールの例外は作らない)」は、**利用者の決定で上書きした**。本文は書き換えず、ここに記録する。

### 例外の範囲と責任
- 範囲: `@modelcontextprotocol/server` 2.6.0 と、それが完全一致で引く `@modelcontextprotocol/core` 2.6.0 **だけ**(2026-12-17 公開。導入時は公開 4 日)。この PR ではほかの依存を上げていない。以後の版は通常どおり 2 週間待つ。1 回限りで、前例にしない(CLAUDE.md の依存の規約に 1 行足した)。
- 新しく入る推移的依存は `@opentelemetry/api` 1.9.1 だけ(2026-03-25 公開。2 週間ルールを満たすので例外の対象外)。
- 責任者: 利用者(セキュリティの例外)。技術決裁: cto の第 4 報(例外は server と core の 2.6.0 だけ)。
- 見直しの期限: **2026-12-31**。GitHub の security advisories(modelcontextprotocol/typescript-sdk)と npm の deprecated、後続版(2.6.x)を確認する。
- 期限の前でも 2.6.0 に影響する advisory が出たら、段 1 の版(server / core 2.3.1)へ戻す。段 2 の PR の「server 2.6.0 への更新」のコミットを revert して再デプロイする(`agents` の除去は戻さなくてよい)。デプロイ後の確認とロールバックは `docs/runbook.md` の「全ツールの経路が変わるデプロイの直後の確認とロールバック」。

### 導入時の確認(証拠)
- `npm audit signatures`(scratch の空ディレクトリで server 2.6.0 だけを入れて実行): 4 packages(server・core・`@opentelemetry/api`・zod)の registry signatures と attestations がすべて verified。
- provenance: server・core とも SLSA provenance v1。repository は `https://github.com/modelcontextprotocol/typescript-sdk`、workflow は `.github/workflows/release.yml`(`refs/heads/main`)。
- integrity(pnpm-lock.yaml と npm registry で一致):
  - server 2.6.0: `sha512-pNAHpwuJ7EhB70XxG3EQOiRSe7/LMA70OaHzK38xnoUaSl/tVxTlqE2OR3fHDcwJsPyS6wNqLMlT4pvWiG7iFg==`
  - core 2.6.0: `sha512-FQ6rdYfD52Nn+wQCUYi+QpHNvFfiBobEcWyUYsWCo4gbmwHoaDwaTTjRQccRW7d4MtfQgdG1JlNlkGh5OzR5bA==`
- lockfile の差分(origin/main との比較): 追加は server 2.6.0・core 2.6.0・`@opentelemetry/api` 1.9.1。削除は server 2.3.1・core 2.3.1 と、`agents`・`@modelcontextprotocol/client`・`@modelcontextprotocol/sdk` とその推移的依存(計 152)。ほかのパッケージの版は動いていない。`vitest` と `@cloudflare/vitest-plugin` の解決キーに `(@opentelemetry/api@1.9.1)` が付いた(vitest の `peerDependenciesMeta` で optional の peer。版は同じ)。
- バンドル(`mise run deploy:check`): 2006.92 KiB / gzip 392.24 KiB → 2082.05 KiB / gzip 406.45 KiB。`@opentelemetry/api` がトレースを切っていても入る(SDK の issue #3388)。Workers の上限から遠い。
- `test/snapshots/tools_list.json` は変わらない。

### 文書化された挙動の変更と、変えたテスト
出典は server の CHANGELOG(2.4.0 / 2.5.0 / 2.6.0)。core の CHANGELOG(同じ範囲)の項目は server の項目の部分集合(#3209・#2782・#3360・#2492・#3254・#3047)で、ほかの挙動の変更はない。

| 変更 | 出典 | テスト |
|---|---|---|
| 非 POST への 405 に `Allow: POST` が付く | 2.4.0、PR #3002 | `test/e2e/mcp-http-surface.test.ts` の GET / DELETE / PUT の 3 件で、期待値に `allow: "POST"` を足した(既存テストの変更はこれだけ) |
| 2026-07-28 の `events/poll` `events/stream` `events/subscribe` `events/unsubscribe` で `Mcp-Name` が必須(無い・`params.name` と違えば 400 / -32020)。Events を提供していなくても要求する | 2.6.0、PR #3209 | `test/e2e/mcp-2026.test.ts` に追加(2.3.1 では 404 / -32601 で落ちることを確認)。Mcp-Name つきなら 404 / -32601 のまま |
| spec のメソッドの params がスキーマに合わなければ -32603 ではなく -32602 | 2.6.0、PR #2492 | `test/e2e/mcp-2026.test.ts` に追加(`tools/list` の `cursor` が数値。2.3.1 では -32603 で落ちることを確認) |

テストは変えていないが、Logbutler には当たらない、または差の出ない変更:
- Host / Origin の照合が大文字小文字を無視する(2.6.0、PR #3320): `http-handler.ts` が渡すホスト名は `URL` の hostname と localhost の一覧で、もともと小文字。差は出ない
- `MissingRequiredClientCapabilityError` が -32021 になる(2.6.0、PR #3202)、`x-mcp-header` の検査(2.4.0 / 2.5.0、PR #2762・#2960・#3167)、`EventStore` の stream ID(2.6.0、PR #3365)、`structuredContent` だけの結果へのテキストの追加(2.5.0、PR #3153)、`outputSchema` の `$ref`(2.4.0、PR #3081)、`requestState`(2.6.0、PR #3351): src で使っていない(grep で確認)
- Ajv の fast-uri の更新(2.4.0 / 2.5.0): ツールの JSON Schema は変わらず、`tools_list.json` のスナップショットも不変
- `createMcpHandler` は 2.6.0 でも Origin / Host の検証と CORS を持たない(ADR 0021 の再審議条件には当たらない)

### 再審議の条件との関係
- 本文の再審議の条件「段 2 で既存の E2E が通らない」に、文言の上では当たる(405 の 3 件が `Allow: POST` で落ちた)。CHANGELOG で文書化された変更なので、司令塔の指示で期待値を意図して変えた(上の表)。それ以外の既存テストは変えずに通った。

### 利用者の承認(2026-12-21、leader 経由)
- 例外の範囲(server と core の 2.6.0 だけ。以後の版は通常どおり 2 週間待つ)と、見直しの期限 2026-12-31 を、利用者が承認した。上の「例外の範囲と責任」はこの承認を受けた内容。

### 独立レビュー後の補足(Carbon の指摘で確認。2026-12-21)
上の表と「差の出ない変更」を、次のとおり補足する(上の記述は書き換えない)。出典の行は SDK の展開物で確かめた。
- **Host / Origin(2.6.0、PR #3320)**: `http:` / `https:` の Origin と Host では差は出ない(`URL` の hostname が小文字になる)。ただし non-special scheme(`app://` `tauri://` など)の Origin は、`new URL(...).hostname` が大文字のまま残る。2.3.1 は `includes` の完全一致(`dist/index.mjs:1619`)で、大文字のホスト名は 403 だった。2.6.0 は `includesHostname`(`dist/index.mjs:1379-1381` で定義、Origin は `:1505`、Host は `:1405`)が大文字小文字を無視するので許可に変わる。403 が許可に変わる方向で、ブラウザや WebView 由来の Origin を持つクライアントにだけ関係する。`mcp-http-surface.test.ts` の期待値には当たらない。
- **-32602 は旧版レーンにも効く(PR #2492)**: spec のメソッド(`initialize` `tools/list` `ping` など)の params 検証エラーは、2.3.1 では `throw new Error(outcome.message)`(`dist/src-Cqbh3MYc.mjs:6857`。JSON-RPC では -32603)、2.6.0 では `ProtocolError(InvalidParams, ...)`(`dist/src-Bhyim4Xz.mjs:7261`)。2026-07-28 レーンだけでなく旧版レーンの応答も変わる。E2E 12-2b に旧版レーンの 1 件を足した(2.3.1 に戻すと落ちることを確かめた)。
- **`events/*` の `Mcp-Name`**: 400 / -32020 になるのは、`params.name` が文字列で本文にあるときだけ(`dist/src-Bhyim4Xz.mjs:5208-5218` の説明)。`params.name` が無い・文字列でないリクエストは、ヘッダーの検査を通って 404 / -32601 になる。表の「無い・`params.name` と違えば」は、`params.name` が文字列のときの話。
- **旧版レーンの `params.requestState`**: 非文字列のとき、2.3.1 は常に -32602(`dist/mcp-DIH4cS6P.mjs:1203-1204`)。2.6.0 は 2026-07-28 レーンで処理したときだけ検査する(`dist/mcp-BsZdsxbD.mjs:839`)ので、旧版レーンでは検査されず、そのままツールが動く。src は `requestState` を使っていないので、実害はない。

### 独立レビュー(2026-12-21)と採否
Sol(`openai/gpt-6.1-sol`)と Carbon(agy の Carbon モデル)に、#14・#15 の差分を独立にレビューさせた。レビューの意見は決裁とは別物で、採否はここに記録する。
- 判定: Sol は #14 マージ可、#15 条件付き。Carbon は #14・#15 とも条件付き。
- 採ったもの(#14): 上の補足 4 点(Host / Origin の non-special scheme、-32602 が旧版レーンにも効くこと、`events/*` の `Mcp-Name` の条件、旧版レーンの `requestState`)の記録。E2E 12-2b に旧版レーンの -32602 を足し、describe 名から「2026-07-28 レーン」の限定を外した。`plans/events-rollout.md` の段 2 の日付の矛盾を直し、2026-12-31 の見直しを手順に入れた。
- 採ったもの(#15): capabilities の見張りの unit(ALL_TOOLS 登録の McpServer で `tools` が `{ listChanged: false }`、prompts / resources の `listChanged`・`subscribe` が `true` でない)と、E2E の `toBe(false)`・`clearTimeout`。`registry.ts` のコメントを実態に合わせた。ADR 0021 の「段 3 は `subscriptions/listen` の上に載せる」の訂正と、ADR 0002 の見張りの追記。
- 採らなかったもの: 旧版レーンの JSON-RPC バッチ + 同 id の `notifications/cancelled` で応答が送られず、apiHandler の `await response.text()` が待ち続ける問題(Carbon の指摘 1。server 2.3.1 から。#15 の `subscriptions/listen` とは別の経路)は、今回は直さず**既知の残り**として ADR 0002 に記録した。読み取りの期限・上限の設計は、段 3(`events/stream` を素通しにする変更)でまとめて扱う。
- Sol の個別の指摘のうち、上に無いものは、この ADR には転記していない。

### 本 PR に入れない既知の不具合
- 2026-07-28 の `subscriptions/listen` に SDK が終わらない SSE を返し、apiHandler が POST の応答を読み切ろうとして待ち続ける。McpServer が `tools.listChanged: true` を広告しているため。server 2.3.1 でも再現する(段 1 からの既存の不具合)ので、cto の決裁どおり段 2 には入れず、別の PR(`fix/mcp-subscriptions-listen`、#15)で listChanged を広告しない形で直す。

## 追記(2026-12-21): 段 3a の方式の見直し(cto 決裁 第 4 報と追補 1・2)と実装
本文と上の追記は書き換えない。上と食い違う点は、この追記が優先する。

### P3 のゲートの位置(訂正)
- 「進め方」の P3 の位置を、日付つきで次のとおり直す: **P3 は段 3 の着手前ではなく、段 3 の PR をマージする前のゲートにする(2026-12-21、cto)**。(**2026-12-23 に変更済み**。末尾の「追記(2026-12-23)」を見る)
- 代わりに、opt-in の判定(`events=true` のクエリの解釈)は `src/mcp/opt-in.ts` の `parseOptIn` 1 か所に閉じ込める。P3 が落ちてクエリ以外の方法に変えるときは、ここを作り直せば済む。不正な値・綴り違い(`event=` など)・重複は、`toolsets` と同じく 400 `invalid_query`。

### 決裁(第 4 報と追補 1・2)の要点
- **イベントは 2 種類**。どちらも description に beta と書き、delivery は push だけ(`poll` と `webhook` を出さない)。
  - `backlog.activity`: `scope` は必須で、受けるのは `project` だけ(`space` は `argument_error`。段 3b の別 PR で入れる)。`project_keys` は必須で最大 5。`categories`(9 種。`other` は選べない)と `activity_type_ids` は任意で、AND で絞る。空の配列や、絞った結果が空になる組み合わせは `argument_error`。
  - `backlog.notification`: 自分の通知のうち「新しく追加されたもの」だけ。引数は取らない。既読化の API は呼ばない。**GET が既読にしないことの確認は、notification を main に入れる条件**(未確認なら、この PR から notification を外す)。(**2026-12-23 に変更済み**。末尾の「追記(2026-12-23)」を見る)
- **payload は許可リスト**。activity は `activity_id`・`type`・`type_name`・`category`・`project_key`・`created`・`created_user_id`・参照(`issue_key`・`wiki_id`・`repository_name`・`pull_request_number`)・`url`。notification は `notification_id`・`reason`・`reason_name`・`project_key`・`issue_key`・`comment_id`・`sender_id`・`created`・`url`(課題を持たない reason では省く)。reason の名前は公式の 14 種を unit で固定し、それ以外は `unknown_N`。
- **cursor** は署名しない。版・イベント名・正規化した arguments・space と利用者のハッシュ・取得元ごとの位置を持つ。合わない・壊れた cursor は、Backlog を呼ぶ前に invalidParams(黙って「今から」に戻さない)。null は「今から」で、0 件でも null でない cursor を返す。eventId は activity が `<space>:activity:<project id>:<activity id>`(project id を残す。追補 1)、notification が `<space>:notification:<利用者のハッシュ>:<notification id>`。
- **走査**:
  - activity は desc で読み、位置の ID 以下に届いたら止める。ID が降順でなければ、配らずに閉じる(terminated / unsupported)。
  - notification は ID の並びに頼って新着を決めない(追補 1)。位置より大きい ID を新着、以下を既知として読み飛ばす。新着の無いページ・短いページ・ページ上限で止め、位置は見た ID の最大値へ進める。新着より前に既知の ID が現れたら、件数だけを診断ログに出す(クライアントには出さない)。次のページへ進むのは、ページの中の ID が降順のときだけ(下の「レビュー後の修正」)。
  - 取得の失敗は位置を進めず、error 通知を出して次の間隔で再試行する。ページ上限に達したら、取れた分を配り、位置を最新へ進め、`truncated: true` を付ける(Carbon の指摘 2 のライブロックを避ける)。
- **寿命**: 締め切りは、MCP トークンの期限(`ctx.auth.expiresAt`。秒)、Backlog トークンの期限(`backlogExpiresAt`。ミリ秒)、最大寿命 **15 分**(追補 1)のうち最も早い時刻。check の間隔は 30 秒。間隔と寿命はコードの引数(`createAuthorizationServer(env, { events })`)で注入し、環境変数にしない(ADR 0008)。
- **予算**(ADR 0006。PR #17 のレビューで数え直した。下の「レビュー後の修正」): check の回数 C = ceil(寿命 / 間隔) = 30、1 回の check で取得元 1 つあたり最大 3 ページ。activity = P(解決)+ P × 3(開始時の check)+ (C − 1) × P × 3(通常の check)= P + C × P × 3(P はプロジェクト数。P = 5 で 455)、notification = 3 + (C − 1) × 3 = C × 3 = 90。401・429・失敗した呼び出しも 1 回と数える。stream 用の Backlog クライアントは `maxRetries: 0` で、この値を `maxApiCalls` にする。超えたら切断する。取得の失敗が 5 回続いても切断する(429 は数えない)。`hasMore` は使わない(SDK が間隔を待たずに次の check を呼び、式から外れるため)。
- **429**: push は `nextPollMs` を見ないので、closure に「次に呼んでよい時刻」(間隔の 2 倍から倍々、8 倍まで)を持ち、それまでの check は Backlog を呼ばずに同じ cursor で空の結果を返す。stream は終わらせない。開始時で cursor が無いときだけ resourceExhausted。
- **401**: SSE を開く前に、stale の印と `backlogExpiresAt` を見る。当たれば、開始時に Backlog が 401 を返したときと同じく、HTTP 401 + `WWW-Authenticate`(既存の経路)。stream の中の 401 は、stale の印を書き終えてから切断する。再接続は開く前の検査で HTTP 401 になり、クライアントがトークンを更新する。
- **403/404**: 開始時(プロジェクトの解決)は SSE の前に forbidden / notFound。配信中は購読全体を forbidden で終える(terminated)。
- **例外とログ**: onSubscribe と check の例外は、固定文の EventsError に丸める(Backlog の文面・値を出さない)。`onerror` は種類だけを出す。診断ログは `events_stream_start` / `events_stream_end`(終了の理由・check の回数)/ `events_check`(状態コード・位置が進んだか・truncated・既知の ID の件数)だけ。
- **listen**: `subscriptions/listen` は、`tools.listChanged` を広告しないこと(#15)で待ち続けない。`events=true` でも同じことを E2E で固定した。

### 利用者の決定(2026-12-21、leader 経由)
- **B5(受け入れる危険)を承認**: 同時購読の数を制限しない。購読の寿命は最大 15 分。購読の寿命の仕組み(止め方ごとの止まるまでの時間)は利用者に説明済み。
  - 要求ごとに EventsExtension を作るので、SDK の `maxSubscriptions` は効かない。同じ利用者が stream を何本も開くと、その本数に比例して Backlog の呼び出しが増える(1 本あたり最大は上の予算の式)。
- **B6(`scope=space`)は実測なしで入れる**(利用者の決定。cto は追補 2 で、案 1 と案 2 の両方を条件に承認)。
  - 段 3a(この PR)は `scope=project` と notification だけ。`scope=space` は直後の別 PR(段 3b)にする。
  - 段 3b では、README とイベントの description に「参加していないプロジェクトの内容が届くかは未検証」と書く。
  - 届きうる項目は payload の項目: `project_key`、`issue_key`、種類、利用者 ID、Wiki の id、リポジトリ名、URL。
  - 認可マトリクスで漏れが見つかったら、space の PR を revert し、既存ツールの問題として上申する。

### 「ステートレスのまま」の答えと、その 3 つの制約(Carbon の指摘 4-1)
永続の状態(Durable Objects・購読用の KV・cron)は増やさず、サーバーの構成はステートレスのまま。ただし `events/stream` の間は、接続ごとに Worker がメモリ上で check を回す長い接続になる。そのため次の 3 つが制約になる。
1. サーバー側で、同じ利用者の同時 stream の本数を制限できない。Backlog の呼び出しは本数に比例する(B5 で受け入れた)。
2. 切断のあいだの取りこぼしを防げるかは、クライアントと Portal が cursor で再接続するかと、Backlog の履歴の保持範囲で決まる。届くかどうかはベストエフォート。
3. KV への書き込みは、stream の中の 401 で置く既存の stale の印(`backlog-stale:`)だけ。購読の状態のための新しいキーは増やさない。

### 既知の制約
- **既存の ID のまま再び通知されたものは、新着として配られない**(notification は ID が位置より大きいものだけを新着とするため)。
- notification は既読・未読の変化を追わない。
- 1 回の check で配る件数は、SDK の `maxEvents`(100)では絞られない。最大は プロジェクト数 × 3 ページ × 100 件。
- payload の形に合わない値(Backlog の応答の想定外の形)は、SDK が黙って捨てる。出せる項目は、形を検証したものだけ。
- stream の止まるまでの時間: ロールバックの反映 + 最大 15 分。稼働中の stream をすぐに止めるには、grant の削除に加えて Backlog 側の連携解除が要る(runbook 5-4)。
- `argument_error` は、Events の上では invalidParams(-32602)に `data.code = "argument_error"` を付けて返す。スキーマで弾く値(`scope=space` など)は SDK の -32602 のままで、`data.code` は付かない。
- `backlog.activity` で `categories` も `activity_type_ids` も指定しなければ、選べない種類(type 17 と未知の type)も `category: "other"` で届く。指定したときは Backlog に `activityTypeId[]` を渡し、Backlog が絞らずに返しても、外の種類は配らない(位置は進める)。
- POST の応答を読み切る apiHandler の読み取りの期限・上限(上の追記で段 3 に回した、旧版レーンのバッチ + `notifications/cancelled` で待ち続ける既知の残り)は、**この PR でも扱っていない**。この PR が読み切らずに流すのは、`events=true` で本文が単独の `events/stream` の要求の SSE だけ。JSON-RPC のバッチは、2026-07-28 レーンでは SDK が 400 / -32600 で拒否し、旧版レーンには Events が無い(-32601)ので、開く前の検査を迂回して `events/stream` に届く経路は無い(E2E で固定)。

### レビュー後の修正(2026-12-21、PR #17 の verifier と Sol の指摘)
- **notification の並び(Sol 1)**: 公式の説明(https://developer.nulab.com/docs/backlog/api/2/get-notification/ と日本語版 https://developer.nulab.com/ja/docs/backlog/api/2/get-notification/)には、`order` が `asc` / `desc` で既定が `desc` とあるだけで、**何を基準に並べるかは書かれていない**。そこで次のようにした。
  - 要求には `order=desc` を明示する。
  - ページの中で ID が降順でなければ、次のページ(`maxId` = そのページの最小の ID)へは進まない。取れた分は配り、位置は見た最大の ID へ進め、続きを読むはずだった(新着があり満杯の)ページなら `truncated: true` を付ける。崩れた箇所の数は診断ログ(`out_of_order`)にだけ出す。
  - 「今から」は `order=desc` の 1 ページ(100 件)を読んで、その最大の ID で決める(呼び出しは 1 回。先頭が最大とは限らないため。cto 決裁 第 5 報で、先頭 1 件から改めた)。
- **予算の数え直し(Sol 2)**: 次は SDK 2.6.0 のソースで確かめた(`node_modules/@modelcontextprotocol/server/dist/ext/events/index.mjs`)。
  - 開始時の check は `StreamSet.open` の中で即時に 1 回(:1946)。
  - 次の check は、前の check が終わってから `#scheduleCheck` が間隔ぶんの setTimeout を置く(:2042-2048、`#check` の最後で次を予約 :2074)。check は重ならない(E2E で固定)。`hasMore` を返さないので、即時の再 check は無い(:1849 の `pagesOn`)。
  - k 回目の通常の check は開始から k × 間隔より後。加えて各 fetch の前に締め切りを見る(`withDeadline`。過ぎていたら Backlog を呼ばずに切断)ので、Backlog を呼べる check は ceil(寿命 / 間隔) 回まで(期限ちょうどの check は呼ばない)。
  - `BacklogClient` は fetch の前に回数を数える(`src/backlog/client.ts:177-178`)ので、401・429・失敗した呼び出しも 1 回に数える。式は `src/events/lifetime.ts` の `activityCallBreakdown` / `notificationCallBreakdown`(内訳: 解決・開始時・通常)。
- **終わらせ方(Sol 3)**: 締め切り・stream の中の 401・予算切れで `server.close()` したとき、SSE の本文が終わり、そのあと Backlog を呼ばないことを E2E で固定した。クライアントが本文を cancel したときも同じ。各 fetch の前に、stream が閉じていないか(cancel・終了。SDK が check に渡す `ctx.signal` と、拡張が切ったかどうか。`withStop`)と締め切りを見て、check の途中で当たったら残りのページ・残りのプロジェクトを呼ばない。応答待ちの fetch は中断しない。この中断は Backlog の失敗として記録も連続エラーへの加算もせず、cursor を進めない(check の途中の cancel は、2026-12-23 の verifier の指摘で直した。それまでは残りを呼んでいた)。予算切れの経路は、テスト用のコード引数 `callBudgetOverride` で上限を下げて通す。
- **429(Sol 4)**: 空の結果では cursor を進めない(同じ cursor を返す。待ちのあいだの更新も、あとで届く)。**429 は連続エラー(5 回)に数えない**。待ちは間隔の 2〜8 倍で、そのあいだ Backlog を呼ばないこと、寿命が 15 分で切れることで、呼び出しは抑えられるため。成功した check で、429 の回数と連続エラーの回数をともに 0 に戻す。
- **配信の保証(Sol 5。再確認で文言を強めた)**: ベストエフォートで、**欠落しないことは保証しない**。
  - `truncated: true` は、検出できた打ち切りや欠落の可能性の知らせ(ページ上限、notification の並びの崩れ、不正な ID を捨てた)。**`false` でも欠落が無いとは保証しない**。
  - 再接続しても、欠落が必ず取り戻せるとは限らない(Backlog の履歴の保持範囲、寿命、ページ上限による)。
  - 再接続で同じイベントが再び届きうるので、クライアントは `eventId` で重複を除く。
  - 初回の「今から」は、購読を始めたときに観測した位置。それより前の更新は届かない。
- **読み切らずに流す判定(Sol 6)**: `events=true` のとき、`events/stream` 以外の応答(`tools/call`・`events/list`)が有限で読み切れることを E2E で固定した。
- **不正な ID と削除(verifier)**: 安全な整数でない ID は捨てて、件数を診断ログ(`invalid_ids`)に出す(位置が NaN にならない)。捨てた check には `truncated: true` を付ける(Sol の再確認。activity と notification の両方)。activity で最新の ID が位置より小さい(削除など)ときは、閉じずに診断ログ(`behind_position`)だけに出す。閉じると再接続を繰り返すため。
- **ログ(verifier)**: 診断ログに、値・トークン・cursor の中身(トークン・space のホスト・プロジェクトのキー・Backlog の文面)が出ないことを、console を spy する E2E で確かめた。

### 未検証の前提(追加。manual-verification の V28〜V32)
- V28 認可マトリクス(既存の P3 の次に見る。プロジェクトから外れたあとの `/notifications` を含む)
- V29 `GET /notifications` は既読にしない(**notification のマージの条件**)(**2026-12-23 に変更済み**。末尾の「追記(2026-12-23)」を見る)
- V30 同じ課題に続けてコメントしたときの通知 ID の並び
- V31 Portal 経由の `events/stream` で `Mcp-Name` の不一致(400 / -32020)が出ない
- V32 Portal が `subscriptions/listen` を呼ぶか。呼ぶなら、待ち続けずに接続を続けるか

### 独立レビュー(第 4 報の案。決裁とは別の意見)と採否
- 判定: Sol(`openai/gpt-6.1-sol`)と Carbon(agy の Carbon モデル。読み取りだけ許可)は、どちらも条件付きの賛成。
- Sol の指摘(第 4 報の上申に添付したもの)の採否:
  - space モードのゲートは、全員への有効化の前では遅い。本番で初めて許す前に置く → 採用(段 3a は `scope=project` だけ。space は別 PR)。ただし Sol の案 2(サーバー側の許可フラグ)は ADR 0008 と衝突するので採らない(PR の分割をコード上のゲートにした)
  - 認可マトリクスを、権限の変更後と再接続にも広げる。漏れたら稼働中の stream も止められること → 採用(V28 にプロジェクトから外れたあとの `/notifications`。即時の停止は runbook 5-4 の連携解除。参加の解除やロールの変更のあとは、配信中の 403/404 で購読を終える)
  - 「全部の更新」は保証できない。覆う範囲の表とベストエフォートを明記 → 採用(README の Events の節)
  - notifications の ID が増えるとは限らない → 採用(並びを仮定しない走査。V30)
  - 「既読化しない」は仮説 → 採用(V29 を notification のマージの条件にした)(**2026-12-23 に変更済み**。末尾の「追記(2026-12-23)」を見る)
  - payload は両方とも許可リスト → 採用
  - 例外(2.6.0)の検証の指摘 → 段 2(#14)と上の追記で扱った
- Carbon の指摘(Events とステートレス)の採否は次のとおり。すべて採った。条件を変える 4 点(最大寿命 15 分、notification は閉じずに読み飛ばす、同時 stream 数は制限しない、listen のハングを塞ぐ)は、cto が追補 1 で承認した。
  - 1-1 `space` はコード上のゲート(別 PR)にする → 採用(段 3a は `scope: "project"` だけ)
  - 1-2 ページ上限で位置を進めないとライブロック → 採用(位置を最新へ進め、`truncated`)
  - 1-3 課題を持たない reason で payload を落とさない → 採用(`notification_id`・`reason`・`reason_name` 以外は任意。`url` は課題のときだけ)
  - 1-4 通知の ID の並びが未検証のまま閉じるとループ → 採用(並びを仮定しない走査。V30)
  - 1-5 cursor を space と利用者に結び付け、eventId の名前空間を分ける → 採用(activity の eventId には、追補 1 のとおり project id を残す)
  - 4-1 ステートレスの答えに 3 つの制約を書く → 採用(上の節)
  - 5-1 grant を消しても stream が残る・秒とミリ秒 → 採用(15 分・runbook 5-4・V28・秒→ミリ秒の変換と E2E)
  - 5-2 `subscriptions/listen` のハング → 採用(#15 で listChanged を広告しない。-32601 で拒否する方式は採らない)
  - 5-3 開始時の 401 の変換・429 の読み飛ばし・push だけの delivery → 採用
  - 5-4 例外の文面を出さない・構造化ログ → 採用
  - 5-5 Portal の `Mcp-Name`・間隔の注入・ADR の分け方 → 採用(V31、`createAuthorizationServer(env, { events })`、スキルは ADR 0023)。ただし `modernRequest` の既定は変えず、`events/*` 用に `eventsRequest`(`params.name` から `Mcp-Name` を付ける)を足した。`Mcp-Name` が無いときの 400 を確かめる既存の E2E(`mcp-2026.test.ts`)が、付かないことを前提にしているため。

### 独立レビュー(PR #17。決裁とは別の意見)と採否
- **verifier**: PASS(変異テスト 15 件。軽微な指摘のみ)。採ったもの: 安全な整数でない ID を捨てて数える、activity の最新の ID が位置より小さいときに閉じずにログだけ、診断ログに値が出ないことの E2E。
- **Sol(`openai/gpt-6.1-sol`)**: 不可。6 点とも採った(上の「レビュー後の修正」)。
  1. notification のページングで、並びが ID 順でないページの次へ進むと飛ばしうる → 採用(`order=desc` の明示、崩れたら次へ進まず truncated、「今から」は先頭 1 件)
  2. 予算を SDK の check の予定に合わせて数え直す → 採用(C = ceil(寿命/間隔)、内訳、失敗も 1 回、check が重ならないことの E2E)
  3. 終わらせ方の統合テスト → 採用(本文が終わる・そのあと呼ばない・cancel・各 fetch の前の締め切り)
  4. 429 で cursor を進めない・連続エラーに数えるか → 採用(進めない。数えない)
  5. 配信の保証の明記 → 採用(README と本 ADR)
  6. 読み切らずに流す判定の E2E → 採用
- **Carbon**(agy の Carbon モデル): 利用枠の上限で未実施。回復後に実施し、採否をここに追記する。→ 実施した。採否は下の「Carbon のレビュー(PR #17・#18)と採否」。
- **verifier(2026-12-23)**: 次の 2 点を指摘。どちらも採る。
  1. check の途中でクライアントが切断しても、その check の残りの Backlog 呼び出しが続く → 各 fetch の前に stream が閉じていないかも見る(上の「終わらせ方」)。activity(2 プロジェクト)と notification の E2E で固定した。
  2. `scope=project` のプロジェクトの解決が、応答の `projectKey` と要求したキーを照合していない(数字だけのキーは `GET /projects/<キー>` で ID と解釈され、別のプロジェクトを購読するおそれがある。Backlog が数字だけのキーを許すかは未確認)→ 一致しなければ `argument_error`(Backlog の応答は文面に入れない)。E2E で固定した。

### cto 決裁 第 5 報(2026-12-21、PR #17 の最終技術レビュー。条件付き承認)
- **lead の判断 4 点を承認**:
  - stream の中の 401・締め切り・予算切れ・連続エラーは、terminated を送らずに `server.close()` で切る。第 1 報で「staging で決める」とした点の結論。`forbidden` で終えると Portal が購読を恒久に終えるおそれがあり、切断なら cursor での再接続に任せられるため(Portal が実際に再接続するかは rollout の確認リスト)。
  - activity で最新の ID が位置より小さいとき(削除など)は、閉じずに診断ログ(`behind_position`)だけに出す。第 3 報の「位置より後ろへ戻ったら閉じる」を、**この場合に限って**上書きする。ページの中・ページ間の順序違反は、従来どおり配らずに閉じる。
  - `argument_error` は -32602(invalidParams)で返し、`data.code` に `argument_error` を入れる。
  - `callBudgetOverride` はコードの引数(テストで予算切れの経路を通すため)。本番は既定のまま(式の値)で、環境変数にはしない。
- **マージ前の修正**(この追記の時点で対応済み):
  - notification の「今から」を、1 ページ読んで最大の ID にした(上の「レビュー後の修正」)。予算の式は変わらない。
  - opt-in の綴り違いは、決めた綴り(squash して `event` / `events`)との一致だけを 400 にする。`event` で始まるだけのキー(`events_enabled` など)は無視する(ADR 0008)。判定は `src/mcp/opt-in.ts` の `misspelledOptInKey` にまとめた(#16 の skills も同じ扱い)。
  - 購読の状態が無いとき(SDK の順序では起きないはず)は、stream が終わる種類(`unsupported`)の EventsError にする(`missingSubscriptionState`)。
- **足したテスト**: 1 回の check が 100 件を超えて返したとき(250 件)、activity・notification とも全件が届く(E2E)。別の利用者の cursor は Backlog を呼ぶ前に拒否する(unit は `test/unit/events-cursor.test.ts` の「利用者(space)が違う」、E2E を追加)。
- **マージの前提(変えない)**: P3、V29(この 2 つは **2026-12-23 に変更済み**。末尾の「追記(2026-12-23)」を見る)、Carbon のレビュー、修正後の head で CI と verifier が通ること、Sol の再確認、#16 のあとの rebase は衝突の解消だけ、利用者のマージの承認。

### Sol の再確認(2026-12-21、e22efcc。決裁とは別の意見)と採否
- 判定: **条件付き**。前回の 5 つの解除条件のうち 3 つは満たし、2 つは条件付きで満たす。
- 求められた 2 点はどちらも採った:
  1. 配信の保証の明記(ベストエフォートで欠落しないことは保証しない、`truncated: false` でも欠落が無いとは限らない、再接続で必ず取り戻せるとは限らない)→ README と上の「レビュー後の修正」に書いた。
  2. 安全な整数でない ID を捨てた check に `truncated: true` を付ける(activity と notification)→ `src/events/scan.ts` で対応し、unit で固定した。
- 補足: C = 30 は check の回数の**上限**で、実際の回数ではない(429 の待ち・締め切り・切断で減る)。455 と 90 は **Backlog の呼び出し**の上限で、Workers のサブリクエストの数とは別物(KV の stale の印の書き込みなどは含まない)。

### Carbon のレビュー(2026-12-21、PR #17・#18。決裁とは別の意見)と採否
- 判定: **#16・#17・#18 とも条件付き**。読み取りだけを許可して実施した。
- 指摘 1(高): cursor の位置のキーの照合が `join(",")` の比較で、`{"10,11": n}` が 2 プロジェクトの購読を通り、過去のイベントの誤配信と壊れた cursor を起こしうる → **採用**。`hasExactPositionKeys`(`src/events/cursor.ts`)で要素ごとに比べる(数・各キーの一致・自分のキー)。activity は解決(Backlog)の前に、キーの数とプロジェクト ID の形(正の整数)も見る。notification は取得元のキー 1 つだけを受け付ける。`decodeCursor` は `__proto__` を拒否し、位置はプロトタイプを持たないオブジェクトにした。unit と E2E(Backlog の呼び出し 0 回)で固定した。
- 指摘 2(高): `PROJECT_KEY_PATTERN` と課題キーの形が先頭の英字を必須にしていて、`2026_DEV` のようなキーで購読の拒否・通知の項目の欠落が起きる → **採用**。公式(Add Project の projectKey: 「Uppercase letters (A-Z), numbers (0-9) and underscore (_) can be used.」、https://developer.nulab.com/docs/backlog/api/2/add-project/ 。先頭の文字の制限は書かれていない)に合わせ、`/^[A-Z0-9_]+$/` と `/^([A-Z0-9_]+)-(\d+)$/` にした。cto 第 5 報の追補により、**文字の許可リストは保つ**(キーはエスケープせずに URL と eventId に入るため)。許可リストの外の文字(`/` `?` `#` `.` `%` `-`・空白・小文字・全角)を拒否することも unit で固定した。
- 指摘 3(中): `scanNotifications` が、並びの崩れていないページで位置に届いても満杯なら次のページを読む → **採用**。並びが崩れておらず、ページの最小の ID が位置以下なら止める。過去の通知が 100 件以上で新着 1 件のとき、Backlog の呼び出しが 1 回で止まることを unit で固定した。予算の式は変わらない(上限は同じ)。
- 指摘 4(中): #16 と #17 の確認項目の番号(V28・V29)の重複と、opt-in の unit テストの統合 → **lead と #16 の側で扱う**。#16 の確認項目は V33・V34 に改番する(#16 の作業者)。opt-in は、#16 のマージ後の rebase で `OPT_IN_KEYS` と `MISSPELLINGS` の表に `skills` を足す形で 1 つにまとめる(cto 第 5 報の追補で rebase の範囲を承認)。
- 指摘 5(低): cursor つきの開始時の check の途中で締め切りを過ぎ、そのあと 429 が返ると、期限切れの SSE が開く → **採用**。429 の分岐で、開始時に `state.expired` か締め切りを過ぎていれば締め切りのエラーにする。unit で固定した。
- 指摘 6(低): 2 プロジェクトの購読の E2E が無い、開始時の失敗の終了理由が `client_closed` になる → **採用**(#16 の `skills/get` の URI の正規化は #16 の側)。2 プロジェクトの位置がそれぞれ進み、片方の失敗で位置を進めない E2E を足した。開始時に失敗した stream の終わりのログの理由を `start_failed` にした(理由が決まっていなければ。forbidden・order_violation はそのまま)。

## 追記(2026-12-21): 段 3b `scope=space`(実測なしで入れる)
本文と上の追記は書き換えない。

### 利用者の決定(B6)と危険の受け入れ
- 利用者は、認可マトリクス(V28)の実測を待たずに `scope=space` を入れると決めた。**参加していないプロジェクトの内容が届くおそれを受け入れる**、という利用者の決定。cto は追補 2 で、案 1(README とイベントの description に未検証と書く)と案 2(段 3a の直後の別 PR にする)の両方を条件に承認した。
- 届きうる項目は payload の項目だけ: `project_key`、`issue_key`、種類(`type`・`type_name`・`category`)、利用者 ID(`created_user_id`)、Wiki の id(`wiki_id`)、リポジトリ名(`repository_name`)、URL。件名・本文・コメント・名前は届かない。
- **認可マトリクスで漏れが見つかったら、この PR を revert し、既存ツール(`logbutler_activity_list` の space)の問題としても上申する**。残す条件(`scope` の明示が必須、`events=true` の opt-in、マトリクスは実測後に記入)はそのまま。
- **すでに配ったデータは、revert しても取り消せない**(クライアントに届いたイベントは回収できない)。

### 仕様
- `backlog.activity` の `scope` に `space` を加える。`space` のときは `project_keys` を受け付けない(指定されたら `argument_error`)。`categories` と `activity_type_ids` は project と同じ。
- `GET /api/v2/space/activities` を、本人のトークンで `order=desc` で読む(activityTypeId[] で絞り、Backlog が絞らずに返しても外の種類は配らない)。走査・順序違反で閉じる・最新の ID が位置より小さいときはログだけ・truncated・403/404・429・締め切り・ログは project と同じ規則。
- cursor の位置は 1 つ(取得元 `space`)。束縛(space と利用者のハッシュ)と正規化した arguments は同じで、scope が違えば arguments が違うので、project の cursor と space の cursor は互いに拒否する(E2E で固定)。
- eventId: プロジェクトのあるアクティビティは `<space>:activity:<project id>:<activity id>` のまま(project と同じ ID になるので、クライアントは重複を除ける)。プロジェクトを持たないもの(type 25・26 のプロジェクトグループなど)は `<space>:activity:space:<activity id>`。プロジェクトは各アクティビティの `project`(id と projectKey を検証)から取り、無ければ `project_key`・課題キー・URL を組み立てない(unit で固定)。**PR #18 のレビューで変更**: space の eventId にするのは表の種類(25・26)で `project` が無いものだけで、それ以外で `project` が欠けた・壊れたものは配らない(下の「PR #18 のレビュー後の修正」)。
- 予算: プロジェクトの解決は無い。開始時の check 3(「今から」なら 1)+ 通常 (C − 1) × 3 = C × 3 = 90(`spaceActivityCallBreakdown`)。

### PR #18 のレビュー後の修正(2026-12-21)
- `project` の扱いを分けた(`spaceActivityEvents`、`src/events/activity-payload.ts`)。プロジェクトを持たない正当な種類は表(`PROJECTLESS_ACTIVITY_TYPES` = 25・26。プロジェクトグループの追加・削除)で決め、`project` が無いときだけ `<space>:activity:space:<id>` で配る。それ以外の種類で `project` が欠けている・壊れているもの(表の種類で `project` が付いていて壊れているものも)は配らず、診断ログに件数だけ(`invalid_project`)を出し、その check に `truncated: true` を付ける。`project` を検証できれば、表の種類でもプロジェクトの eventId にする。表の種類で実データに `project` が付かないかは未検証(V28 の手順 (4))。
- 同じアクティビティを `scope=project` と `scope=space` で取ったとき、eventId と payload が一致することを unit で固定した。
- README とイベントの description に、参加していないプロジェクトのメタデータ(project_key・issue_key・種類・利用者 ID・Wiki の id・リポジトリ名・URL)が届く可能性があること(未検証)と、忙しいスペースでは `truncated` が常に付き、最近のイベントの観測であって全件の同期ではないことを書いた(E2E で文言を確かめる)。
- E2E を足した: space の 429(stream を終わらせず、待ちの間は呼ばない)、忙しいスペースの truncated(読み残した古い側は次の check でも配らない)、`project` の欠けた項目を配らずに truncated と件数のログ。

### 独立レビュー(PR #18。決裁とは別の意見)と採否
- **verifier**: PASS。
- **Sol(`openai/gpt-6.1-sol`)**: 条件付き。指摘 1(`project` の欠けた・壊れた項目を space の eventId で配らない)と 2(メタデータが届きうることと、忙しいスペースの truncated の明記)を採った(上の「PR #18 のレビュー後の修正」)。位置の更新・ページの境界・cursor の分離は、段 3a の共有のコード(`scanActivities`・cursor の束縛)とテストで固定済みのため、変更なし。
- **Carbon**(agy の Carbon モデル): 条件付き。採否は段 3a の追記の「Carbon のレビュー(PR #17・#18)と採否」にまとめた。#18 に効くのは指摘 1(space の cursor も取得元のキー 1 つだけを `hasExactPositionKeys` で受け付ける)・指摘 2(`2026_DEV` のようなキーのアクティビティも scope=space で配る。unit で固定)・指摘 5(共有のコード)で、段 3a を merge で取り込んだ。

## 追記(2026-12-23): P3 と V29 を測らずにマージする
本文と上の追記は書き換えない(変更した行には短い注だけを付けた)。上と食い違う点は、この追記が優先する。

- **経緯**: P3 と V29 はマージの前に測る予定だったが、測定に使える環境が用意できなかった
- **利用者の承認**: P3 が外れると「Portal 経由では使えない機能が main に残る」ことを示されたうえで、P3 と V29 を測らずに、公式文書を根拠に #16・#17・#18 をマージし、下流の環境で確かめる案を選んだ。本番へのリリースと有効化の承認は、これとは別に取る
- **cto の決裁 第 6 報**: P3 と V29 を「マージの条件」から「有効化の条件」に移す
  - **P3**: Portal 経由で `events=true` を有効にする前の必須の確認にする。落ちたら代替を作らずに再上申する。直接の接続では使えるので、自動では revert しない
  - **V29**: 公式文書をマージの根拠として認める。実測は、`backlog.notification` を購読する前の必須の確認に移す。既存のツール 3 回(count、list、count)で測れるので、`events=true` は要らない。未読の件数が減ったら、notification を Events から外して再上申する
- **上書きした前の決裁**:
  - 「P3 はマージ前のゲート」(第 3 報の「段 3 の着手前のゲート」を、2026-12-21 に改めたもの)
  - 「V29 が未確認なら notification を外す」(第 4 報・第 5 報)
- **V29 の根拠と限界**(2026-12-23 に日本語版で確認):
  - https://developer.nulab.com/ja/docs/backlog/api/2/count-notification/ : `alreadyRead` は「お知らせ一覧で確認したかどうかの条件。お知らせ数のリセットを実行すると既読になります。」
  - https://developer.nulab.com/ja/docs/backlog/api/2/reset-unread-notification-count/ : リセットは `POST /api/v2/notifications/markAsRead` で、「このAPIは未読のお知らせすべての`alreadyRead`を`true`にします。」
  - つまり、既読にするのは別の API だと書いてある。Events が呼ぶのは `GET /api/v2/notifications` だけで、この POST は呼ばない。ただし、**GET が既読にしないという明文は無い**
- **P3 の根拠と限界**: ADR 0023 の同じ日の追記と同じ。`/authorize` と `/token` の `resource` がクエリ付きの URL でも通ることは E2E で固定した(`test/e2e/client-control.test.ts`)。実際の Portal が何を送るかは未確認
- 有効化の順番は `plans/events-rollout.md`、すぐ止める条件は `docs/runbook.md` の「Events とスキルの有効化: 順番とすぐ止める条件」

### 独立レビュー(2026-12-23、main を統合した 2361ba3。決裁とは別の意見)と採否
- **verifier**: PASS。指摘はすべて文書とコメントで、採用した(README の「見られないもの」に未検証の断り、切断の検知を確認リストに追加、runbook 5-4 の「すぐに止める」の前提が未確認であること、`project_keys` の上限のコメント)。
- **Sol(`openai/gpt-6.1-sol`)**: 条件付き。マージを止める確定した不具合は無い。前回の 2 条件は、`truncated` は満たす、配信の保証の明記は Sol からは未確認(README と上の「レビュー後の修正」にあることを確かめた)。
  - マージの前: Sol が読めなかった部分の裏付け(位置の不正なキー、解決のキーの不一致、`?constructor=1`、重複、Events とスキルの 4 通り)→ 対応する unit / E2E があることを確かめた。コードの変更は無い。
  - 有効化の前: 漏えいの封じ込めの手順、未検証の対象に広げないこと、配信中の権限の剥奪、最終の構成・15 分超の再接続・停止手順の実測 → **すべて採用**(runbook と `plans/events-rollout.md`)。
  - 既知の点: 切断のときに応答待ちだった最後の fetch の結果は処理されうる(`withStop` は次の呼び出しを始めないだけ)。

### 段 3b の独立レビュー(2026-12-23、main を統合した 398ddaf。決裁とは別の意見)と採否
- **verifier**: PASS。有効化の手順に space の確認が漏れていた点を採用した(`plans/events-rollout.md`・runbook・V28)。段 3a の追記にある「スキーマで弾く値(`scope=space` など)」の例は、段 3b で受け付けるようになったので今は当てはまらない。
  - `project_keys` は公開の inputSchema では任意になった(`scope=project` で無い・空なら `argument_error`)。payload の `project_key` も任意(プロジェクトを持たない種類で省く)。段 3a は未リリースなので、互換の問題は無い。
  - 残した点: space の順序違反・配信中の 401 / 403 と、stream の `call_budget` には専用の E2E が無い(共有のコードで、project 側の E2E と予算の式の unit がある)。
- **Sol(`openai/gpt-6.1-sol`)**: 条件付き。マージを止める不具合・退行・漏えいは見つからない(受け入れ済みの危険を除く)。マージの前の条件(読んだコードが 398ddaf であること、CI と既存のテスト、README と description の注意書き)は確かめた。有効化の前は、既存のゲート(V29・P3・停止の準備・運用者だけ)を守る。

## 追記(2026-12-24): 既定を有効にする
本文と上の追記は書き換えない。上と食い違う点は、この追記が優先する。

- **利用者の指示**(leader 経由、原文): 「デフォルトでtrueにしてほしい query stringsは不要」
- **読み方**: 「URL に何も付けなくても有効」と読んだ。`=false` は止める手段として残す
- **cto の決裁 第 7 報**(条件付き承認):
  - 省略・空・`true` は有効、`false` だけが無効。不正値・綴り違い・重複の 400 は変えない。既定は機能ごとの表(`src/mcp/opt-in.ts`)で、1 行を戻せば片方だけを無効に戻せる
  - クエリの廃止(常に有効)は却下。`events=false` が関係のないクエリとして無視され、止めたつもりで動き続けるため
  - `events=false&skills=false` の広告は、この変更の前のクエリなしと同じにする(止める手段の契約。E2E で固定)
  - `toolsets` / `read_only` とは連動させない。同時購読の上限や、環境変数・KV での停止は足さない
  - **V29 の実測を、Events の既定を有効にする PR のマージの条件にする**(測らないなら、利用者の明示の受け入れ)。V28 は条件にしない(既定で公開している `logbutler_activity_list` と同じ API・同じ本人のトークンで、読める範囲は広がらないため)
- **上書きした前の決裁**:
  - 「クエリが無ければ capability を宣言しない」「クエリなしなら既存の E2E が無変更」(第 3 報)→ 既定で宣言する。`tools_list.json` は変えない。「クエリが無ければ広告しない」の E2E は、検査の中身を減らさずに `=false` へ移した
  - 「スキルの初期リリースは opt-in」(第 4 報。ADR 0023)→ 既定で有効
  - 「運用者だけで 1 つずつ、全員への有効化は別の承認」(第 6 報)→ **デプロイが全員への有効化になる**。代わりの確認は、デプロイの前に置く(`plans/events-rollout.md` の手順 6・7、runbook)
- **P3 の位置づけ**: 有効化の条件から、「登録ごとに `=false` で止められるかの条件」に変わった
- **止める手段**: 主はロールバック(反映 + 最大 15 分)。補助は URL の `events=false` / `skills=false`(P3 が前提。開いている stream には効かない)
- **既定の接続で応答が変わるもの**: 広告する capabilities(`resources` と `extensions`)、`events/*` と `skills/*`。`events/poll` と `events/subscribe` は、今までどおり使えないが、未対応の 404 / -32601 から、200 の JSON-RPC エラー(-32026 / -32602)に変わる。`tools/list` は変わらない
- **V29 は測らずにマージする**: 購読した人の未読の通知が、読む前に既読になりうり、元に戻せない危険を示したうえで、利用者が「測らずに進める」を選んだ(2026-12-24、leader 経由)。決裁の「測らないなら、利用者の明示の受け入れ」に当たる。根拠は公式文書だけ(2026-12-23 の追記)で、実測は無い。デプロイの前に測ることを勧める。未読の件数が減ったら、notification を Events から外して再上申する
- **利用者が受け入れ直した危険**(2026-12-24、leader 経由): デプロイした時点で全員に有効になること、`scope=space` で見えないはずの更新が届かないかは未確認のこと、同時購読の数を制限しないこと、課題を作るスキルが全員に見えること(自動承認のクライアントでは、確認なしに書き込まれうる)、Events が beta であること
- **2026-12-31 の見直しとの関係**: SDK を 2.3.1 へ戻すと、全員の接続から Events とスキルが消える
- **確かめた範囲**: 旧版の initialize は、こちらの応答の形までを確かめた。旧版の実際のクライアントと Portal が、増えた広告を受け付けるかは未確認
- **再審議の条件**: V29 で未読が減った、既定の接続のまま Portal の同期・ツールの呼び出し・認可が壊れた、`=false` で変更の前の広告に戻らない、デプロイ単位の停止や `toolsets` との連動を求められた、SDK を戻すことになった

### 独立レビュー(2026-12-24。決裁とは別の意見)と採否
- **verifier**: コードとテストは仕様どおり。`events=false&skills=false` は、変更の前のクエリなしと 72 要求(状態コード・ヘッダー・本文)で一致した。指摘は文書とテスト 1 件で、すべて採用した(V29 が不合格ならデプロイしないこと、Portal の登録 URL の変更の注意、既定が無効の版の指定、`events/poll` と `events/subscribe` のエラーコードの固定)
- **Sol(`openai/gpt-6.1-sol`)**: 確定した不具合の指摘は無い
  - 採用: デプロイの直後に、Portal 経由のクエリなしの接続と `=false` の登録を確かめる。旧版の実クライアントは未確認と書く。即時の停止を保証しないことを明記し、ロールバックの演習を任意の項目にした
  - 不採用: ロールバックの演習を出荷の必須条件にすること(停止時間は受け入れ済みの危険で、行うかは運用者が決める)。候補版をデプロイの前に Portal へ登録すること(検証用の環境を必須にしない。今の版での接続と、デプロイの直後の確認で代える)

## 追記(2026-12-31): SDK 2.6.0 の例外の見直しの結果(例外を閉じる)

2026-12-21 の追記で決めた期限どおりに見直した。**例外を閉じ、版は server / core 2.6.0 のまま変えない**(利用者の決定。2026-12-31、leader 経由)。

- **公開からの期間**: 公開は core が 2026-12-17 18:52 UTC、server が同日 18:55 UTC。日付の数え方では 2026-12-31 で 2 週間になる。満 14 日になるのは 2027-01-01 03:55 JST で、見直した時点(2026-12-31 10:30 JST ごろ)では約 17 時間足りない。その時刻を過ぎれば通常の 2 週間ルールを満たし、例外は要らなくなる
- **脆弱性**: 2.6.0 に影響する advisory は server・core とも 0 件(GitHub の advisory。`pnpm audit` にも両パッケージは出ない)。server 2.x の既知の 4 件は、2.1.0 か 2.3.0 で直っている
- **npm の deprecated**: 2.6.0 には server・core とも印が無い
- **後続版**: 無い(latest は 2.6.0)。main に入った未公開の修正に、Logbutler が急いで要るものは見当たらない
- **中身の同一性**: lockfile の integrity は、npm の値とも、2026-12-21 の追記の記録とも一致する
- **確かめていないこと**: 公表されていない脆弱性の有無。公開後の issue は、題名の一覧と数件の本文だけを見た。テストと実機の確認はしていない
- **残す条件**: 2.6.0 に影響する advisory が出たら server / core 2.3.1 へ戻す(手順は 2026-12-21 の追記)。戻すと、全員の接続から Events とスキルが消える
- 以後の版は通常どおり、公開から 2 週間待つ。AGENTS.md の依存の規約から、例外の一文を消した
