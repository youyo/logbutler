# デプロイと運用の手順書

Logbutler(Backlog 用 Remote MCP サーバー)を、自分の Cloudflare アカウントと Backlog スペースで動かす手順。**下流の運用者**(このリポジトリ = upstream を元に、自分のリポジトリを作って運用する人)の視点で書く。
**upstream の作業では実デプロイをしていない**。設計の理由は [ADR 0011](adr/0011-upstream-downstream-deploy.md)。
デプロイ後の確認は [docs/manual-verification.md](manual-verification.md)。
エージェント(Claude Code / Codex)に「下流のセットアップを手伝って」と頼むと、この手順書に沿って案内するスキル(`.claude/skills/logbutler-setup/`)が使われる。秘密値の投入とブラウザ操作は人間が行う。

## 全体像

- upstream(このリポジトリ)の追跡ファイルは、下流では**一切編集しない**。だから `git pull` が競合しない。
- アカウント固有の値(Worker 名、KV id、ドメイン、Backlog スペース、client id / secret)は、下流の GitHub Actions の **Variables / Secrets** に置く。
- デプロイのたびに、`wrangler.jsonc`(upstream の共有設定)と Variables から、デプロイ用の設定 `wrangler.deploy.jsonc`(gitignore 済み)を生成し、`wrangler deploy -c wrangler.deploy.jsonc` する。`compatibility_date` や `main`、`observability`、bindings の追加などは、upstream を pull するだけで届く。
- 下流の運用者がやることは、最初に **KV を 1 回作る**・**Backlog の OAuth アプリを登録する**・**Variables / Secrets を登録する**の 3 つだけ(ファイルの追加・編集はない)。

前提: [mise](https://mise.jdx.dev/) 導入済み(手元で操作する場合)、Cloudflare アカウント(分析系ツールを使うなら有料プラン。manual-verification の V13)、Backlog スペースの管理者権限(OAuth アプリの登録に必要)、カスタムドメインを使うなら、その DNS ゾーンが同じ Cloudflare アカウントにあること。

以降 `<domain>` は公開するホスト名(例 `logbutler.example.com`。カスタムドメインを使わないなら workers.dev のホスト名)、`<space>` は Backlog のスペース名(例 `example`、ホストは `example.backlog.com`)。

## 設定値の対応表

| 設定 | 置き場所 | 値の例 | 備考 |
|---|---|---|---|
| Worker 名 | Variable `LOGBUTLER_WORKER_NAME` | `logbutler` | 小文字英数字とハイフン(63 文字以内)。**未設定なら deploy.yml はジョブごと飛ばされる** |
| KV namespace `OAUTH_KV` の id | Variable `LOGBUTLER_KV_NAMESPACE_ID` | 32 桁の 16 進 | 手順 2-1 で 1 回だけ作る |
| `BACKLOG_SPACE_HOST` | Variable `LOGBUTLER_BACKLOG_SPACE_HOST` | `<space>.backlog.com` | スキーム・スラッシュなし |
| `PUBLIC_BASE_URL` | Variable `LOGBUTLER_PUBLIC_BASE_URL` | `https://<domain>` | https のオリジン。末尾スラッシュ・パスなし。issuer とトークンの audience の元 |
| カスタムドメイン(任意) | Variable `LOGBUTLER_CUSTOM_DOMAIN` | `<domain>` | あれば `custom_domain` の route になり workers.dev は無効。なければ workers.dev で公開。デプロイ時に DNS と証明書が作られる(そのホスト名に既存の DNS レコードがあると失敗するので先に消す) |
| 添付アップロード用の R2 バケット(任意) | Variable `LOGBUTLER_UPLOAD_BUCKET_NAME` | `logbutler-uploads` | 添付を URL 経由で受け取る経路(ADR 0018)。あれば binding `UPLOAD_BUCKET` として付く。なければ binding ごと外れ、`issue_attachment_prepare` が出ない(base64 の経路は動く)。使うなら手順 2-4 の**ライフサイクルルールが必須** |
| `BACKLOG_CLIENT_ID` | Secret `BACKLOG_CLIENT_ID` | Backlog が発行 | コミットしない。Worker の secret としてデプロイ時に投入される |
| `BACKLOG_CLIENT_SECRET` | Secret `BACKLOG_CLIENT_SECRET` | Backlog が発行 | 同上 |
| Cloudflare API トークン | Secret `CLOUDFLARE_API_TOKEN` | 手順 2-2 | |
| Cloudflare アカウント ID | Secret `CLOUDFLARE_ACCOUNT_ID` | 32 桁の 16 進 | ダッシュボードの右側などで確認 |
| Backlog のリダイレクト URI | Backlog のアプリ設定 | `https://<domain>/callback` | `PUBLIC_BASE_URL` + `/callback` と完全一致 |
| MCP の接続 URL | MCP クライアント / Portal | `https://<domain>/mcp` | 必要なら `?toolsets=...&read_only=true` |

`LOGBUTLER_*` の値に `<...>` のプレースホルダが残っている、形式が違う、必須値が空、のいずれかだと、生成(`mise run deploy:render`)が項目名を挙げて失敗する(値は表示されない)。
起動した Worker 側の検査は ADR 0010。

## 0. 下流リポジトリを作る

どちらでもよい。いずれも、upstream の追跡ファイルは編集しない。

- **fork**: GitHub の Fork で作る。**fork 先では GitHub Actions が既定で無効**なので、Actions タブで有効化する(有効化しないと `deploy.yml` が動かない)。
- **ミラー**: 空のリポジトリを作り、upstream を remote に足して push する。

  ```sh
  git clone <upstream の URL> logbutler && cd logbutler
  git remote rename origin upstream
  git remote add origin <自分のリポジトリの URL>
  git push -u origin main
  ```

**upstream の取り込み**: 下流の `main` で `git pull upstream main`(fork なら `git remote add upstream <upstream の URL>` を先に)して push する。追跡ファイルを編集していないので競合しない。
push すると `deploy.yml` が走り、新しい設定でデプロイされる。

## 1. Backlog 側: OAuth アプリの登録

Backlog の OAuth 2.0 アプリは、**スペースの設定画面ではなく、Backlog 開発者サイト**で登録する: <https://backlog.com/developer/applications/>(nulab.com の開発者サイトにリダイレクトされる)。登録には Nulab アカウントでのログインが要る。

1. 開発者サイトにログインし、アプリケーションの新規登録を開く。
2. 次を入力して登録する。
   - アプリケーション名: 任意(同意画面に出る。例 `Logbutler`)
   - リダイレクト URI: `https://<domain>/callback`(= `LOGBUTLER_PUBLIC_BASE_URL` + `/callback`。1 文字でも違うと Backlog が拒否する)
3. 登録後に表示される **クライアント ID** と **クライアントシークレット** を控える(シークレットはあとで再表示できない場合がある)。手順 3 で Secrets に入れる。

**検証環境と本番を分ける場合**は、それぞれの公開 URL に対するアプリを別々に登録する(リダイレクト URI がアプリごとに決まるため)。1 つのアプリに複数のリダイレクト URI を登録できるかは**未確認**。
1 デプロイ = 1 Backlog スペース。複数のスペースを使うなら、スペースごとに別の下流リポジトリ(または別の Variables)・別の Worker 名・KV・ドメインを用意する。

## 2. Cloudflare 側

### 2-1. KV namespace の作成(1 回だけ手動)

```sh
mise install && mise run install
pnpm exec wrangler login        # ブラウザで Cloudflare にログイン
pnpm exec wrangler kv namespace create logbutler-oauth
```

出力された `id`(32 桁の 16 進)を、Variable `LOGBUTLER_KV_NAMESPACE_ID` に登録する。`--update-config` は使わない(リポジトリのファイルを書き換えないため)。

### 2-2. API トークン

Cloudflare ダッシュボード → My Profile → API Tokens で、**最小権限**のカスタムトークンを作る(Account Owned Token でもよい)。

| 権限 | レベル | 用途 |
|---|---|---|
| Workers Scripts : Edit | Account | Worker のアップロードと secrets の投入 |
| Workers KV Storage : Edit | Account | KV を wrangler が参照・操作する(デプロイ時の binding 検証)。対象は作成した namespace だけに絞れる場合は絞る |
| Workers R2 Storage : Edit | Account | 添付アップロード用の R2(手順 2-4)を使う場合だけ。デプロイ時の binding 検証(**権限名は未検証**) |
| Zone : Read | Zone(対象ゾーンのみ) | カスタムドメインを使う場合だけ |
| DNS : Edit | Zone(対象ゾーンのみ) | カスタムドメインを使う場合だけ(DNS レコードと証明書の作成) |

Account Resources は自分のアカウントだけ、Zone Resources は対象ゾーンだけに限定する。権限が不足してデプロイが失敗したら、wrangler のエラーに出る権限名を足す(**権限名と必要な組み合わせは公式ドキュメントで確認すること。ここでは未検証**)。
トークンの値は Secret `CLOUDFLARE_API_TOKEN` に、アカウント ID は `CLOUDFLARE_ACCOUNT_ID` に登録する。

### 2-3. 前段の保護(任意)

Logbutler の前段に Access や MCP Server Portal を置く場合は別途設定する(次節)。Logbutler 自体は DCR 対応の OAuth 付き MCP サーバーとして振る舞い、Access の設定を持たない。

### 2-4. 添付アップロード用の R2 バケット(任意。ADR 0018)

`issue_attachment_upload` を、LLM に base64 を書き出させずに URL 経由で使えるようにする(Claude Code など、shell の `curl` が Worker に届くクライアント向け)。使わないなら何もしなくてよい(binding が付かず、従来どおり動く)。

```sh
pnpm exec wrangler r2 bucket create logbutler-uploads
# 必須: 一時ファイルを 1 日で消すライフサイクルルール(接頭辞ごとに 1 つ)
pnpm exec wrangler r2 bucket lifecycle add logbutler-uploads expire-ticket ticket/ --expire-days 1
pnpm exec wrangler r2 bucket lifecycle add logbutler-uploads expire-data data/ --expire-days 1
pnpm exec wrangler r2 bucket lifecycle add logbutler-uploads expire-claim claim/ --expire-days 1
pnpm exec wrangler r2 bucket lifecycle list logbutler-uploads   # 3 つのルールを確認
```

確認項目は manual-verification の V18〜V24。

バケット名を Variable `LOGBUTLER_UPLOAD_BUCKET_NAME` に登録する。

- **ライフサイクルルールは必須**。完了した分は Worker が消すが、PUT だけして完了しなかったファイル・失敗した処理の状態は、このルールでしか消えない。発行数の上限は設けていない(ADR 0018 の「限界」)ので、ルールが無いと R2 に溜まり続ける。
- R2 の有効化に支払い方法の登録が要るかは未検証(manual-verification の V23)。
- バケットは Logbutler 専用にする(ほかの用途のオブジェクトを置かない)。
- アップロード URL(`https://<domain>/uploads/<upload_id>`)は**秘密の URL**で、知っていれば誰でも prepare から 60 秒以内に 1 回だけ PUT できる(完了は PUT の成功から 15 分以内)。Workers Logs にはリクエストの URL が残るので、ログを見られる人とログの保持期間を確認しておく(5-1)。

## 3. GitHub に Variables / Secrets を登録する

下流リポジトリの Settings → Secrets and variables → Actions。

| 種別 | 名前 | 必須 |
|---|---|---|
| Variable | `LOGBUTLER_WORKER_NAME` | 必須(未設定だと deploy.yml が動かない) |
| Variable | `LOGBUTLER_KV_NAMESPACE_ID` | 必須 |
| Variable | `LOGBUTLER_BACKLOG_SPACE_HOST` | 必須 |
| Variable | `LOGBUTLER_PUBLIC_BASE_URL` | 必須 |
| Variable | `LOGBUTLER_CUSTOM_DOMAIN` | 任意 |
| Variable | `LOGBUTLER_UPLOAD_BUCKET_NAME` | 任意(添付の URL 経路を使うなら。手順 2-4) |
| Secret | `CLOUDFLARE_API_TOKEN` | 必須 |
| Secret | `CLOUDFLARE_ACCOUNT_ID` | 必須 |
| Secret | `BACKLOG_CLIENT_ID` | 必須 |
| Secret | `BACKLOG_CLIENT_SECRET` | 必須 |

登録後、`main` への push か、Actions の `Deploy` を手動実行(workflow_dispatch)でデプロイされる。流れは lint → test → 設定の生成 → `wrangler deploy -c wrangler.deploy.jsonc --secrets-file <一時ファイル>`。
`BACKLOG_CLIENT_ID` / `BACKLOG_CLIENT_SECRET` は、ランナーの一時領域に 0600 の JSON として書かれ、ジョブ終了時に消える(ログには出さない)。`--secrets-file` は追加・更新のみで、ほかの secrets を消さない。
secrets を入れる前にデプロイされると、設定チェックにより `/healthz` が 503(`missing` に 2 つの secret)になる。これは想定どおり。

### デプロイ後の最小確認

```sh
curl -s https://<domain>/healthz                       # {"status":"ok"} と 200
curl -s https://<domain>/.well-known/oauth-protected-resource/mcp   # resource が https://<domain>/mcp
mise run verify:oauth -- https://<domain>/mcp           # OAuth の通し確認(ブラウザで Backlog のログインと同意)
```

`/healthz` が 503 なら、本文の `missing` / `invalid` が直すべき項目(ADR 0010)。`verify:oauth` の使い方は [README](../README.md#実環境の-oauth-確認mise-run-verifyoauth)、続きの確認は [docs/manual-verification.md](manual-verification.md)。

### 全ツールの経路が変わるデプロイの直後の確認とロールバック

`/mcp` のハンドラの移行(ADR 0021)や SDK の更新のように、全ツールの共通の経路が一度に変わるデプロイに使う。`/healthz` だけでは合格にしない。全体の段取りは `plans/events-rollout.md`。段 2(server 2.6.0 への更新と `agents` の除去。ADR 0022 の 2026-12-21 の追記)のデプロイも、段 1 と同じこの確認とロールバックを使う。戻し先は段 1 の版。

**デプロイの前に(1 回)**: 戻し先を控える。

- `pnpm exec wrangler deployments list --name <Worker 名>` で、今動いている版の version ID を控える。下流の `main` のコミット SHA も控える。
- 自動デプロイを止める権限があることを確かめる(`gh workflow disable Deploy -R <下流の owner/repo>`)。upstream の取り込みを自動化しているなら、その止め方も控える。

**デプロイの直後**: 次を順に確かめる。1 つでも期待と違えば、下のロールバックをする。

| # | 確認 | 期待 |
|---|---|---|
| 1 | `curl -s https://<domain>/healthz` | 200 と `{"status":"ok"}` |
| 2 | `mise run verify:oauth -- https://<domain>/mcp`(新しい認可) | 全段階が成功する(終了コード 0)。`tools/list` の個数は、R2 の binding があれば 89、なければ 88(ツールを足したらその数)で、デプロイ前と同じ |
| 3 | `curl -si -X POST https://<domain>/mcp -H 'Content-Type: application/json' -d '{}'`(未認証) | 401 と `WWW-Authenticate: Bearer ... resource_metadata="https://<domain>/.well-known/oauth-protected-resource/mcp"` |
| 4 | `mise run verify:oauth -- "https://<domain>/mcp?toolsets=user&read_only=true"` | 成功し、ツールは 3 個(`user_me` `user_list` `user_get`)。クエリが `/mcp` まで届いている |
| 5 | 既存のクライアント(Claude、Portal 経由の接続など) | 再認可なしに使い続けられる。トークンの期限が切れたあとも、更新して使える |
| 6 | MCP クライアントで、読み取りツールを 1 つ(例 `logbutler_issue_list`、`logbutler_user_me`)と、書き込みツールを 1 つ(確認用の課題に限る。例 `logbutler_issue_comment_add`)呼ぶ | どちらも `isError` なし。書き込みは Backlog の画面でも確かめる |
| 7 | Workers Logs(ダッシュボードの Workers & Pages → Logbutler → Logs、または `pnpm exec wrangler tail <Worker 名>`)を 1 時間以上(運用者が決めた期間)見る | デプロイ前と比べて、5xx・例外の率、応答時間、認証の失敗(401)が増えていない。`/mcp` の 403 が急に増えていない(Origin の検証。ADR 0021)。`{"event":"mcp_handler_error",...}`(`/mcp` のハンドラの例外。ADR 0021)が出ていない |

**ロールバック**(下流リポジトリで行う)。`wrangler rollback` だけでは下流の `main` は戻らず、次の push で問題のある版が再びデプロイされる。必ず次の順にする。

1. Deploy ワークフローを止める: `gh workflow disable Deploy -R <下流の owner/repo>`
2. Worker を戻す: `pnpm exec wrangler rollback <控えた version ID> --name <Worker 名>`(ダッシュボードの Deployments からでもよい)
3. 下流の `main` で、取り込んだ変更を `git revert` して push する(Deploy は止めてあるので、デプロイは走らない)
4. Deploy を再開する: `gh workflow enable Deploy -R <下流の owner/repo>`。必要なら workflow_dispatch で、戻した版を改めてデプロイする
5. 上の 1〜7 の確認をもう一度する

### Events とスキルの有効化: 順番とすぐ止める条件

> **デプロイ = 全員への有効化**。Events(ADR 0022)とスキル(ADR 0023)は既定で有効なので、この版をデプロイした時点で、URL に何も付けていない接続のすべてで使えるようになる。運用者だけで試す期間は無い。だから、確認はデプロイの**前**に行う。

**デプロイの前に**(今動いている版で行う。飛ばすなら、運用者がその危険を受け入れる)。詳しい手順は `plans/events-rollout.md`。

1. **Portal の「Require user auth」が、Logbutler の登録で有効なこと**。無効だと、管理者の資格で取ったイベントが Portal の利用者全員に届く
2. 運用者が `?skills=true&events=true` を付けた登録で、Portal 経由で 1 回つなぐ(この機能を含み、既定が無効の版が動いているとき)。ふだんのツールが動き、スキルが見え、購読できること(V31〜V33 の要点。P3 の測定にもなる)
3. V29 と、V28 のうち手元のアカウントで測れるもの。V29 で未読の件数が減ったら、デプロイせずに upstream に知らせる
4. 戻し先の version ID と、Deploy を止める手順を控える(上の「デプロイの前に」)

ほかの変更と混ぜずにデプロイすると、ロールバックがそのまま「無効に戻す」になる。

**デプロイの直後**: 上の 1〜7 を、URL に何も付けない接続で確かめる。`events=false&skills=false` を付けた運用者専用の登録で、スキルもイベントも出ないことも見る(登録ごとに止められることの確認)。

**最初の 1 日に見るもの**(Workers Logs と、ダッシュボードの Worker の Metrics):

- `events_stream_start` の本数と、`events_stream_end` の終了理由(`order_violation` や `call_budget` が続かないか)、`events_stream_rejected` の数
- Backlog の 429(購読が多い利用者のふだんのツールが止まっていないか)
- Worker の要求数と CPU 時間(購読が増えると費用も増える)

**止める手段は 2 つ**:

| 手段 | 効く範囲 | 注意 |
|---|---|---|
| 主: ロールバック(上の手順) | 全員 | 最悪の停止時間は、ロールバックの反映 + 15 分 |
| 補助: 接続 URL(Portal ならその登録の URL)に `events=false` / `skills=false` を付ける | その登録・その接続だけ | Portal がクエリを保つこと(P3)と、登録の URL をすぐ変えられることが前提(置き換えや再認証が要るかは未確認。Terraform なら先に plan で確かめる)。開いている stream には効かない(最大 15 分続く)。URL から `events=true` を外しても止まらない |

**すぐ止める条件**(1 つでも当たったら止める):

| 起きたこと | 止め方 |
|---|---|
| 再認可を求められる・401 が増える・ツールの数が変わる・エラー率が上がる・Portal の同期が失敗する | リリース全体を戻す(上のロールバック) |
| ログやイベントに、トークン・件名・コメント・名前が出た | Events を止めて、ロールバックする。セキュリティの問題として upstream に報告する(公開の issue に値を書かない) |
| 見えないはずのプロジェクトや、他人宛ての内容が届いた | Events を止めて、upstream に報告する。`scope=space` で起きたなら、段 3b の変更を revert する |
| 取得や購読で、通知の未読の件数が減った | Events を止めて、upstream に報告する(既読は元に戻せない) |
| Backlog の 429 でふだんのツールが止まった、数秒おきの再接続や 401 を繰り返す | URL に `events=false` を付ける。15 分で止まらなければロールバックする |
| Portal 経由で 400 / -32020 が出た、または再認可・再接続・設定の更新のあとにクエリが落ちた | 400 / -32020 なら Events を止める。クエリが落ちるなら、登録ごとの `=false` は効かないので、止めるときはロールバックする。upstream に報告する |
| 診断ログに、`events_check` の `truncated`・`out_of_order`・`invalid_project` や、`events_stream_end` の理由 `order_violation` が毎回出る | upstream に報告する。ふだんのツールに影響があれば Events を止める |

**情報が漏れたとき**(トークン・本文・見えないはずの内容・他人宛ての内容)は、URL に `events=false` を付けるだけでは足りない(ほかの登録・直接の接続と、開いている stream には効かない)。続けて次を行う。担当者は、デプロイの前に決めておく。

1. リリース全体を戻す(上のロールバック)
2. 影響した利用者の grant を消し、Backlog 側の連携も解除する(5-4)。トークンが出たなら、Backlog 側の連携解除で失効させる
3. 出てしまったログの閲覧を絞り、消せるものは消す
4. 即時の停止は保証できない(最悪の停止時間は下)。配ったデータは取り消せない

「Events を止める」は、上の「止める手段は 2 つ」のどちらかを行うこと。既に開いている stream は最大 15 分続く(最悪の停止時間は、ロールバックの反映 + 15 分)。特定の利用者の stream をすぐに止める方法は 5-4。

### デプロイ後の実 Backlog 確認(`mise run test:live`、任意)

デプロイ済みの Worker と実 Backlog に対して全ツールを呼ぶスイート(`test/live/`)。`mise run test` と CI には含まれない。実 Backlog に書き込むので、**テスト用のプロジェクトを用意して**から実行する。

```bash
mise run verify:oauth -- https://<domain>/mcp                                  # 先に認証して状態ファイルを保存する
LOGBUTLER_LIVE_PROJECT_KEY=<テスト用プロジェクトのキー> mise run test:live
```

- 書き込むのはそのプロジェクトの中だけ。課題・ドキュメントは名前に `[live <実行時刻>]` が付き、削除できないので残る。プロジェクト設定(カテゴリー・バージョン・状態・カスタム属性)はスイートが作ったものだけを追加・更新・削除し、失敗しても最後に消す(消せなかったときは `afterAll` の失敗として名前が出るので、手動で消す)。
- **`project_settings` のツールを確かめるため、認証したユーザーに、そのプロジェクトの管理者権限が必要**(状態の追加は管理者、カスタム属性は管理者かプロジェクト管理者。カテゴリー・バージョンも「全権限」)。権限がないと該当テストが `permission_error` で失敗する。
- プロジェクトの状態には、完了集合(完了 / 対応済み / Closed / Done / Resolved)に入るものと入らないものが各 1 つ以上必要。カスタム状態は、スイートが `status_add` で作る(8 個の上限に空きが 1 つ要る)。
- 詳細(環境変数・リクエスト数・対象外)は [README](../README.md#実環境-e2emise-run-testlive)。

### 予備の経路: 手元からの手動デプロイ

Actions が使えないときや、検証環境を手元から更新したいとき。値は `mise.local.toml`(gitignore 済み。コミットしない)の `[env]` に書く。

```toml
[env]
LOGBUTLER_WORKER_NAME = "logbutler"
LOGBUTLER_KV_NAMESPACE_ID = "<32 桁の 16 進>"
LOGBUTLER_BACKLOG_SPACE_HOST = "<space>.backlog.com"
LOGBUTLER_PUBLIC_BASE_URL = "https://<domain>"
# LOGBUTLER_CUSTOM_DOMAIN = "<domain>"   # カスタムドメインを使う場合だけ
# LOGBUTLER_UPLOAD_BUCKET_NAME = "logbutler-uploads"   # 添付の URL 経路を使う場合だけ(手順 2-4)
```

```sh
mise run deploy:render      # wrangler.deploy.jsonc を生成(Cloudflare には何もしない。値の検証もここ)
mise run deploy             # 生成 → wrangler deploy -c wrangler.deploy.jsonc
# secrets(初回と更新時だけ。プロンプトに値を貼る。コマンドラインに値を書かない)
pnpm exec wrangler secret put BACKLOG_CLIENT_ID -c wrangler.deploy.jsonc
pnpm exec wrangler secret put BACKLOG_CLIENT_SECRET -c wrangler.deploy.jsonc
```

`mise run deploy:check` は、環境変数なしでダミー値の設定を生成して `wrangler deploy --dry-run` するだけ(Cloudflare へは何も変更しない)。R2 の `UPLOAD_BUCKET` あり・なしの 2 つの形を通す。upstream の CI がこれを使う。

## 4. 前段に Access や Portal を置く場合

Logbutler の前段に Cloudflare Access や MCP Server Portal を置く場合は、Logbutler の外側で別途設定する(この手順書では扱わない。Logbutler は Access 連携を持たない。ADR 0009)。
Logbutler は DCR 対応の OAuth 付き MCP サーバーとして振る舞う。

Portal に登録するときの注意:

- 認証方式は **OAuth(DCR による自動登録)+ Require user auth** にする。各ユーザーが Portal の Connect から自分の Backlog アカウントで認可する(Portal のコールバック `https://<portal-host>/servers-callback` が DCR の `redirect_uri` として登録される)。
- **Access の Managed OAuth は有効にしない**。公式ドキュメントが「自前の OAuth を持つサーバーには使わない」と明記しており、Logbutler は自前の OAuth 認可サーバーである。
- サーバー URL は `https://<domain>/mcp`。ツールを絞るなら `?toolsets=...&read_only=true`。Events とスキルは既定で有効で、使わない登録では `events=false` / `skills=false` を付ける(Portal がクエリを保持するかは未検証。manual-verification の P3)。**Portal の「Require user auth」を有効にする**(無効だと、管理者の資格で取ったイベントが全員に届く)。

確認項目は manual-verification の「Portal を使う場合」(P1〜P5)。

## 5. 運用

### 5-1. ログの見方

`wrangler.jsonc` の `observability` で Workers Logs を有効にしている。ダッシュボード(Workers & Pages → logbutler → Logs)か、`mise run deploy:render` のあと `pnpm exec wrangler tail <Worker 名>` で見る。

**トークンやシークレットはログに出ない設計**。アクセストークン・リフレッシュトークン・`client_secret` は grant の `props`(暗号化して KV)にだけあり、エラーメッセージでも伏せる。ログで見る手がかり:

| ログ | 意味 |
|---|---|
| `{"event":"config_invalid","missing":[...],"invalid":[...]}` | 設定チェックの失敗。項目名だけ(値は出ない)。`/healthz` にも同じ内容が出る |
| `tool <名前> failed unexpectedly: ...` | ツールで想定外の例外(トークンは伏せ字) |
| `idempotency cache read/write failed: ...` | 冪等キャッシュ(KV)の失敗。ツールは止まらない |
| `{"event":"backlog_token","grant_type":"authorization_code"\|"refresh_token","expires_in":N,"refresh_token_rotated":true\|false}` | Backlog のトークン取得・更新。`expires_in` は Backlog が返した寿命(秒)。`refresh_token_rotated` は更新時だけ(リフレッシュトークンが変わったか) |
| `{"event":"token_exchange","grant_type":...,"backlog_remaining_seconds":N,"needs_refresh":bool,"stale_marker":bool,"refreshed":bool,"access_token_changed":bool,"ttl_basis":"new_token"\|"backlog_remaining","access_token_ttl":N}` | MCP のトークン発行・更新のたびの判定(ADR 0014)。残り秒数は `props` 上の Backlog の期限まで(更新前)。`needs_refresh` は保存期限を過ぎている(残り 0 以下)。Backlog を更新するのは `needs_refresh` か `stale_marker` のときだけ。`access_token_changed` は Backlog を更新したときだけ(`false` なら Backlog が同じアクセストークンを返した)。`ttl_basis` は MCP の寿命の決め方: `new_token` は新しい期限 - 60 秒、`backlog_remaining` は Backlog の残り + 5 秒(上限 1800・下限 60)。期限内に `access_token_ttl` が小さくなるのは想定どおり(次の更新を失効直後に来させる) |
| `{"event":"backlog_unauthorized","backlog_remaining_seconds":N,"stale_marked":bool}` | `/mcp` で Backlog が 401。残り秒数が正なら保存期限より前に失効している(ADR 0001 の未検証 5)。`stale_marked` は次の更新で Backlog を更新させる印を置けたか |
| `{"event":"mcp_handler_error","error_name":"<例外名>"}` | `/mcp` のハンドラで想定外の例外(応答は 500 の JSON-RPC)。値(message など)は出さない。ADR 0021 |
| `{"event":"backlog_stale_read_failed"}` / `{"event":"backlog_stale_clear_failed"}` | 印(KV)の読み取り・削除の失敗。更新は期限による判定で続く |
| `{"event":"upload_storage_failed","error":"<例外名>"}` | 添付アップロードの R2(`UPLOAD_BUCKET`)の想定外の失敗(ADR 0018)。PUT は 503、ツールは `generic_error`(`retryable: true`)。例外の文面は upload_id を含みうるので出さない |

**添付アップロードの URL がログに残る**(ADR 0018)。アプリは upload_id をログに出さないが、Workers Logs(`observability`)は `PUT /uploads/<upload_id>` のリクエスト URL を記録する。URL は 60 秒で PUT を受け付けなくなり、1 回 PUT されたら上書きできない(409)ので、漏れても後から使える期間は短い。それでも、ログを見られる人を限り、保持期間をアカウントの設定で確認しておく(保持期間はプランで決まる。公式ドキュメントで確認すること)。

### 5-2. Backlog の client secret のローテーション

1. Backlog のアプリケーション設定で、クライアントシークレットを再発行できる場合は再発行する(再発行できない場合は、新しいアプリケーションを登録して client id / secret の両方を差し替える。その場合、既存の grant は旧 client id で発行されたリフレッシュトークンを持つため、**全員が再認可**になる)。
2. GitHub の Secrets (`BACKLOG_CLIENT_SECRET`、`BACKLOG_CLIENT_ID` も変えたなら同様)を更新し、`Deploy` を手動実行する(手元なら `pnpm exec wrangler secret put BACKLOG_CLIENT_SECRET -c wrangler.deploy.jsonc`)。secret の更新は新しいバージョンとして即座に反映される。
3. 切り替えの間(Backlog 側で旧シークレットが無効になってから Worker に新しい値が入るまで)は、Backlog のトークン更新が失敗し、MCP のトークン更新が 503(`temporarily_unavailable`)になる。grant は残るので、新しい値を入れれば自然に回復する。間を短くするため、2 を先に準備しておく。
4. `mise run verify:oauth -- https://<domain>/mcp` と、`--refresh-only` で更新できることを確認する。

### 5-3. KV に保存されるもの

`OAUTH_KV` の中身(キーの接頭辞):

| 接頭辞 | 内容 |
|---|---|
| `client:<clientId>` | DCR で登録された MCP クライアント |
| `grant:<backlogUserId>:<grantId>` | ユーザーごとの認可(**Backlog のトークンを含む `props`**。ライブラリが暗号化して保存) |
| `token:<backlogUserId>:<grantId>:<id>` | Worker が発行した MCP のアクセストークン / リフレッシュトークンの記録(ハッシュ) |
| `idem:<backlogUserId>:<ツール名>:...` | 書き込みツールの冪等キャッシュ(TTL 5 分。ツールの結果の JSON。ADR 0005) |
| `backlog-stale:<backlogUserId>:<grantId>` | `/mcp` で Backlog が 401 を返した grant の印(TTL 15 分。値は `1` だけでトークンは入らない)。次の MCP の更新で Backlog も更新し、成功したら消える(ADR 0001 の未検証 5) |

R2(`UPLOAD_BUCKET`。任意。ADR 0018)の中身。どれもライフサイクルルールで 1 日後に消える(手順 2-4):

| 接頭辞 | 内容 |
|---|---|
| `ticket/<upload_id>` | prepare が発行したアップロード URL の券(`{uid, expiresAt}`。expiresAt は PUT の受付期限 = prepare から 60 秒)。完了時に消える |
| `data/<upload_id>` | PUT されたファイルの本文(20 MiB まで)。保存時刻(R2 の `uploaded`)から 15 分以内なら完了できる。完了時に消える |
| `claim/<upload_id>` | 完了処理の状態(`claimed` / `released` / `attached` / `done`。二重添付を防ぐ)。消さずに残し、ライフサイクルで消える |

### 5-4. ユーザーの接続を無効化する(grant の削除)

Backlog のユーザー ID を調べ(`logbutler_user_me` の `id`、または Backlog のユーザー管理画面)、そのユーザーの grant とトークンを KV から削除する。

```sh
# 一覧(実際に消す前に確認)
pnpm exec wrangler kv key list --binding OAUTH_KV -c wrangler.deploy.jsonc --remote --prefix "grant:<backlogUserId>:"
pnpm exec wrangler kv key list --binding OAUTH_KV -c wrangler.deploy.jsonc --remote --prefix "token:<backlogUserId>:"
# 削除(1 キーずつ。キー名は一覧の出力から)
pnpm exec wrangler kv key delete "<キー>" --binding OAUTH_KV -c wrangler.deploy.jsonc --remote
```

grant を消すと、そのユーザーの MCP トークンは使えなくなり、リフレッシュもできない(再認可が必要)。Backlog 側の権限も取り消すなら、Backlog の個人設定で、そのアプリケーションの連携を解除してもらう。
全員を無効にしたい場合は、Backlog のアプリケーションを削除する(以降の Backlog トークン更新はすべて失敗する)か、`BACKLOG_CLIENT_SECRET` を変更する。

**稼働中の Events の stream(ADR 0022)は、grant を消しても止まらない**。OAuthProvider がトークンを確かめるのは要求の開始時の 1 回だけなので、既に開いている `events/stream` は、要求の中に持っている Backlog トークンで最大 15 分(stream の最大寿命)配信を続ける。早く止めるには、grant の削除に加えて、Backlog 側の連携も解除する(解除した時点で発行済みのトークンが 401 になるかは**未確認**。ならなければ最大 15 分続く。上のとおり個人設定での連携解除か、Backlog のアプリケーションの削除)。Backlog のトークンが使えなくなれば、次の check で Backlog が 401 を返し、stream は切れる(再接続は HTTP 401 になる)。

### 5-5. 障害時の切り分け

まず `curl -s https://<domain>/healthz` で設定の状態を見る。次に、症状から:

| 症状 | 原因の見方 |
|---|---|
| `/healthz` が 503 | 設定の欠け。本文の `missing` / `invalid` の項目を直す(secret の投入、Variables の修正) |
| `/healthz` 以外が 500 `server_misconfigured` | 同上(ログに項目名) |
| MCP クライアントが `/mcp` で 401 を受け、再認可になる | Backlog が 401(トークン失効)のとき、Logbutler は HTTP 401 + `WWW-Authenticate: Bearer error="invalid_token"` を返し、クライアントにリフレッシュさせる。リフレッシュが `invalid_grant` なら Backlog 側で連携が解除された(再認可が必要) |
| ツールが `isError` で `rate_limited`(`retryable: true`) | Backlog が 429(約 1 分 600 回)。`Retry-After` が 10 秒以内なら最大 2 回自動で待つ。それでも 429 なら、そのまま返す。しばらく待つ |
| ツールが `api_error`(`retryable: true`) | Backlog の 5xx、または通信失敗・タイムアウト(30 秒)。Backlog 側の障害を疑う |
| ツールが `permission_error`(403) / `not_found`(404) | そのユーザーの Backlog 権限・存在しない ID |
| ツールが `api_error`(`retryable: false`)で「範囲を絞る」 | 1 回の呼び出しの Backlog API 上限を超えた。対象のプロジェクトや期間を絞る。無料プランの subrequest 上限(50)に当たっている可能性もある(manual-verification V13) |
| `response_too_large` | 応答がサイズ上限を超えた。絞り込むか `max_response_tokens` を指定する(ADR 0007) |
| `issue_attachment_prepare` が出ない | R2 の binding が無い(`LOGBUTLER_UPLOAD_BUCKET_NAME` が未設定)。設定すれば次のデプロイで出る(ADR 0018) |
| `PUT /uploads/<id>` が 404 / 409 / 411 / 413 | 404: PUT の受付期限切れ(prepare から 60 秒。prepare からやり直す)・未発行・binding なし。409: 2 回目の PUT。411: `Content-Length` が無い(`curl -T` は付ける)。413: 20 MiB 超え。400: 0 バイト、または送った大きさが `Content-Length` と違う。503: R2 の障害や送信の中断(何も保存されないので、prepare から 60 秒以内なら同じ URL で再送できる) |
| `issue_attachment_upload`(`upload_id`)が `retryable: true` | 未アップロード・処理中・Backlog の失敗。同じ引数で再試行すれば、二重に添付せずに続きから完了する(ADR 0018)。`not_found`(`retryable: false`)は期限切れ(PUT の成功から 15 分超、または PUT されないまま 60 秒超)・別人の upload_id で、prepare からやり直す |
| 認可画面でエラー | `redirect_uri` の不一致(Backlog のアプリ設定の `https://<domain>/callback`)、`PUBLIC_BASE_URL` の誤りが多い。`mise run verify:oauth` の `metadata` 段階が `PUBLIC_BASE_URL` と接続先の食い違いを検出する |

### 5-6. 匿名で呼べるエンドポイント

`/register`(DCR)と `/authorize` の同意画面は、誰でも匿名で呼べる(ADR 0009)。Backlog のログインを通らない限り有効な grant は作られないが、匿名の DCR でも KV にクライアント登録が書き込まれる。
レート制限は Logbutler に実装していない。必要なら前段の Cloudflare WAF / Rate Limiting で `/register` を制限する(manual-verification V16)。

## 6. Terraform などで管理する場合

このリポジトリには Terraform を入れない。Access アプリや Portal を別のリポジトリ(IaC)で管理する場合は、上の「設定値の対応表」の値(ドメイン、`/mcp` の URL、OAuth 方式、Managed OAuth を有効にしないこと)を渡せばよい。
Worker 自体(KV・ドメイン・vars)は `wrangler.jsonc` と Variables から生成する設定(ADR 0011)が定義しており、`Deploy` ワークフロー(または `mise run deploy`)で反映する。Terraform で Worker や KV も管理する場合は、二重管理にならないよう、どちらか一方に寄せる。
