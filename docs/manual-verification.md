# 実機確認リスト

Logbutler はまだ実デプロイしていない。これまでの ADR と `docs/tool-diff-from-logvalet.md` に「未検証の前提」として書いたものを、ここに集約する。
ユーザーが検証用の環境を用意したら、この表の順に実施し、**結果の欄に記入する**(実施はユーザーの指示を受けてから)。
デプロイ手順は [docs/runbook.md](runbook.md)。

## 使い方

- 表記: `<domain>` は Logbutler の公開ドメイン、`<space>` は Backlog のスペース名、`BASE=https://<domain>`。
- **検証用の Backlog スペースとプロジェクトを使う**。書き込みを伴う項目(V08・V11)は、検証用プロジェクトでだけ行う。本番のスペースで試さない。
- トークン・クライアントシークレット・`.verify-oauth.local.json` の中身を、この表・Issue・チャットに**貼らない**。値の代わりに「一致 / 不一致」「あり / なし」を書く。
- 結果は `OK` / `NG` / `要対応` のどれかで記入し、`メモ` に日付・環境(例: `staging, 無料プラン`)・気づきを書く。NG は該当 ADR / tool-diff の「未検証の前提」を更新する。
- 実施前の準備: runbook の手順 0〜3(下流リポジトリ、Backlog アプリ、Cloudflare、Variables / Secrets とデプロイ)を終え、`curl -s $BASE/healthz` が `{"status":"ok"}` を返すこと。

## 実環境の OAuth 確認ツール `mise run verify:oauth`

V01(一部)・V03・V05・V06・P1〜P3 の確認に使う、テスト用の小さな MCP クライアント。使い方の詳細は [README](../README.md#実環境の-oauth-確認mise-run-verifyoauth)。

```sh
mise run verify:oauth -- $BASE/mcp                                     # フル検証(ブラウザで Backlog のログインと同意を 1 回する)
mise run verify:oauth -- "$BASE/mcp?toolsets=user&read_only=true"      # クエリつき
mise run verify:oauth -- $BASE/mcp --refresh-only                      # 保存済みの状態で更新だけ(Backlog のトークン期限切れ後に使う)
```

- 人が操作するのは、ブラウザでの Backlog のログインと同意の 1 回だけ。
- 終了コード 0 なら全段階が成功。各段階(`metadata` `register` `authorize` `token` `tools_list` `user_me` `refresh` `user_me_after_refresh`)の成否と、`expires_in`、リフレッシュでトークンが変わったかが出る。
- 状態ファイル `.verify-oauth.local.json` はリフレッシュトークンを含む。検証が終わったら削除する。
- このツールが見られるのは MCP 側のトークン(Logbutler 発行)。**Backlog 側のリフレッシュトークンの挙動は見えない**(V01 は別手順)。

---

## A. Backlog との OAuth(ADR 0001)

### V01 Backlog のリフレッシュトークンがローテーションするか

- 出典: [ADR 0001 の未検証 1](adr/0001-oauth-server-in-worker.md)
- 目的: 更新のたびに `refresh_token` が変わるか。実装は両対応だが、ローテーションする場合の並列更新の競合(`invalid_grant`)の起こりやすさを知る。
- 手順(Logbutler を通さず Backlog に直接。検証用のクライアント ID / シークレットを使う):
  1. ブラウザで `https://<space>.backlog.com/OAuth2AccessRequest.action?response_type=code&client_id=<クライアントID>&redirect_uri=https://<domain>/callback&state=x` を開き、ログイン・同意する。
     runbook 手順 1 で登録済みの Backlog の OAuth アプリ（リダイレクト URI `https://<domain>/callback`）を使う。認可コードは 1 回しか使えず有効期限も短いので、取得後すぐ手順 3 に使う。
  2. 移動先の `https://<domain>/callback?code=...&state=x` は Logbutler が拒否するが(state の cookie が無い)、アドレスバーの `code=` の値を控える(1 回しか使えない)。
  3. シェルで次を実行する(トークンは変数にだけ入れ、画面に出さない):
     ```sh
     read -rs CLIENT_SECRET; read -rs CODE   # 値を貼る(画面に出ない)
     T1=$(curl -s -X POST https://<space>.backlog.com/api/v2/oauth2/token \
       -d grant_type=authorization_code -d client_id=<クライアントID> -d client_secret=$CLIENT_SECRET \
       -d redirect_uri=https://<domain>/callback -d code=$CODE)
     R1=$(echo "$T1" | jq -r .refresh_token)
     echo "expires_in(最初): $(echo "$T1" | jq .expires_in)"
     T2=$(curl -s -X POST https://<space>.backlog.com/api/v2/oauth2/token \
       -d grant_type=refresh_token -d client_id=<クライアントID> -d client_secret=$CLIENT_SECRET -d refresh_token=$R1)
     echo "更新応答に refresh_token があるか: $(echo "$T2" | jq 'has("refresh_token")')"
     echo "ローテーションしたか: $([ "$(echo "$T2" | jq -r .refresh_token)" != "$R1" ] && echo はい || echo いいえ)"
     echo "expires_in(更新後): $(echo "$T2" | jq .expires_in)"
     T3=$(curl -s -X POST https://<space>.backlog.com/api/v2/oauth2/token \
       -d grant_type=refresh_token -d client_id=<クライアントID> -d client_secret=$CLIENT_SECRET -d refresh_token=$R1)
     echo "古いリフレッシュトークンで再更新できるか: $(echo "$T3" | jq 'has("access_token")')"
     unset CLIENT_SECRET CODE T1 T2 T3 R1
     ```
- 期待結果: 実装はどちらでも動く。ローテーションする(`いいえ`でなく`はい`)場合は、最後の行が `false`(古いものが失効)なら競合に弱いので、V02 を丁寧に確認する。
- 結果: ローテーション [ **いいえ**(少なくとも有効期限内の更新で同じアクセストークンが返るとき) ] ／ 古いトークンの再利用 [ 未確認(ローテーションしないので同じリフレッシュトークンを使い続ける) ] ／ 判定 [ OK ] ／ メモ: 2026-10-29 04:29 の検証用 Worker のログ `backlog_token` `{"grant_type":"refresh_token","expires_in":1755,"refresh_token_rotated":false}`。失効後の更新でローテーションするかは未観測(実装は両対応)。
- 運用中のログでも確認できる: `{"event":"backlog_token","grant_type":"refresh_token",...,"refresh_token_rotated":true|false}`(値は出ない。runbook 5-1)。
- 2026-10-29 の観測(ADR 0001 の未検証 5): 保存期限より先に Backlog のトークンが 401 になった。あわせて、更新で**アクセストークン**が変わったか(`token_exchange` の `access_token_changed`)も記録する。同じトークンが返るなら、`expires_in` を信じて期限を延ばすと実際より遅い期限を保存することになる。

### V02 KV の結果整合性がリフレッシュ直後のトークン利用に影響しないか

- 出典: [ADR 0001 の未検証 2](adr/0001-oauth-server-in-worker.md)
- 目的: リフレッシュ直後に別ロケーションの isolate が古い `props`(失効済みの Backlog リフレッシュトークン)を読んで `invalid_grant` にならないか。V01 でローテーションする場合に重要(しない場合は影響なし)。
- 手順:
  1. `mise run verify:oauth -- $BASE/mcp` を実行して成功させる(状態が保存される)。
  2. Backlog のアクセストークンが期限(`expires_in`、V03)に近づくまで待つ。MCP のトークン更新で Backlog も更新される条件は「Backlog の保存期限を過ぎている、または stale 印がある」(ADR 0014。期限内の更新は同じトークンが返るだけなので行わない)なので、**認可の約 1 時間後(Backlog の失効直後)**に次を行う。
  3. `mise run verify:oauth -- $BASE/mcp --refresh-only` を、**間隔をあけずに 5 回以上連続で**、できれば別のネットワーク(スマートフォンのテザリングなど、別ロケーションに届く経路)からも実行する。
  4. 最初の更新から 2 分以内に、別経路から `--refresh-only` と `tools/call` を行う(KV の伝播が最大 60 秒ほどかかる想定)。
  5. `mise run verify:oauth -- https://<domain>/mcp --refresh-only` を同時に 3〜5 本起動する（例: シェルで各コマンドに `&` を付けて並列実行し、最後に `wait`）。
- 期待結果: すべて `user_me_after_refresh` が OK。`invalid_grant`(`authorize を再度` の案内)や 503 が出ない。出た場合は NG とし、発生の間隔・経路を記録する。並列実行（手順 5）: すべて成功する。V01 で Backlog のリフレッシュトークンがローテーションすると分かった場合、1 本以上が invalid_grant で失敗するなら ADR 0001 の未検証 1（並列更新の競合）が現実の問題になる。結果を記入し、失敗した場合は ADR 0001 に追記する。
- 結果: 連続 [ 未実施 ] ／ 別経路 [ なし ] ／ 並列 [ **5 本 / 5 本成功** ] ／ エラー [ なし(並列実行時) ] ／ 判定 [ **OK**(並列のみ) ] ／ メモ: 2026-10-29 07:01、Backlog の失効(05:00 取得のトークン)後に、同じ状態ファイルの複製 5 つから `--refresh-only` を同時に実行。5 本とも `refresh` と `user_me_after_refresh` が OK。Worker のログは `backlog_token` が 5 件(`expires_in:3599`、`refresh_token_rotated:false`)、`token_exchange` が 5 件(`backlog_remaining_seconds:-3695`、`refreshed:true`、`access_token_changed:true`)。直後の `/mcp` 5 件もすべて 200。その後 5 つの状態を順に使うと、**有効だったのは 1 つだけ**で、残る 4 つは `invalid_grant: Invalid refresh token`。原因は workers-oauth-provider の grant の書き込みが後勝ちになること(Logbutler 側の不具合ではない)。Backlog はローテーションしない(V01)ので、Backlog 側の競合は起きない。別経路(別 colo)からの連続実行は未実施。
- 2026-10-29 の観測(ADR 0001 の未検証 5、検証用 Worker): 02:57 認可 → 03:11〜03:56 に `/token` 十数回(すべて 200)→ 03:56:06 の `/token` の MCP トークンで 03:57:00 から全ツールが HTTP 401 → 03:58 ごろの `/token` の後に回復。KV が古い `props` を返したのなら保存期限は 03:57 のままで 03:56:06 にも Backlog を更新したはずなので、**KV の結果整合だけでは説明できない**(V03 の寿命の食い違いの方が疑わしい)。
- 対策後の確認: Backlog が 401 を返すと `backlog_unauthorized`(`stale_marked: true`)が出て、直後の `/token` で `token_exchange` が `stale_marker: true, refreshed: true` になること。`stale_marker: false` のまま 401 が続くなら、`/mcp` と `/token` が別 colo で印が伝播していない(数十秒で回復するはず)。

### V03 Backlog のアクセストークンの実際の `expires_in`

- 出典: [ADR 0001 の未検証 3](adr/0001-oauth-server-in-worker.md)
- 目的: 約 1 時間と想定している Backlog の `expires_in` の実値。MCP のアクセストークンの寿命(30 分)の前提。
- 手順: V01 の手順 3 で出る `expires_in` を記録する。`verify:oauth` が出す `expires_in` は MCP 側(30 分以下)なので区別する。
- 期待結果: 3600 秒前後。MCP の 30 分より十分長い。短い(30 分以下)場合は `src/auth/token-exchange.ts` の `MCP_ACCESS_TOKEN_TTL_SECONDS` を見直す。
- 結果: Backlog `expires_in` = [ 初回(コード交換): 未観測(失効後の更新は 3599。寿命は約 1 時間) ／ 有効期限内の更新: **残り寿命(残り秒数)**。04:29 の更新で `expires_in: 1755`(失効は 04:58 ごろ) ] ／ MCP `expires_in` = [ 1800 以下(ADR 0014 の式) ] ／ 判定 [ 要対応 → 対応済み(ADR 0014) ] ／ メモ: 寿命は約 1 時間(02:57 取得 → 03:57 に 401)。期限内の更新は期限を延ばさない。
- 運用中のログでも確認できる: `backlog_token` の `expires_in`(コード交換と更新の両方)。**応答の `expires_in` と実際の寿命が一致するか**も確認する: `backlog_unauthorized` の `backlog_remaining_seconds` が正(保存期限より前に 401)なら一致していない。
- 2026-10-29 の観測(ADR 0001 の未検証 5): 02:57 に取得したトークンが 03:57 に 401(寿命は約 1 時間で想定どおり)。一方で 03:26〜03:56 のどこかで行われたはずの更新が実際の寿命を延ばさなかった疑いがある。V01 の手順 3 で、`T1` と `T2` の `access_token` が同じか(`[ "$(echo "$T1" | jq -r .access_token)" = "$(echo "$T2" | jq -r .access_token)" ] && echo 同じ`)も記録する。
- 結果(追記): 更新でアクセストークンが [ **同じ**(有効期限内の更新。04:29 の `token_exchange` が `access_token_changed: false`) ／ 失効後の更新: **新しいトークン**(`access_token_changed: true`、`expires_in: 3599`、ローテーションなし)。2026-10-29 05:00 の検証用 Worker のログ: `backlog_token` `{"grant_type":"refresh_token","expires_in":3599,"refresh_token_rotated":false}`、`token_exchange` `{"backlog_remaining_seconds":-104,"needs_refresh":true,"refreshed":true,"access_token_changed":true,"ttl_basis":"new_token","access_token_ttl":1800}` ] ／ メモ: これを受けて、Backlog の更新は保存期限を過ぎたとき・stale 印があるときだけにし、MCP の寿命を Backlog の残り + 5 秒にした(ADR 0014)。

### V04 Backlog の `redirect_uri` 検証と client_secret のフォーム送信

- 出典: [ADR 0001 の未検証 4](adr/0001-oauth-server-in-worker.md)
- 目的: Backlog が `redirect_uri=https://<domain>/callback` の完全一致を要求しても通ること、client_secret をフォームで送る方式が通ること。
- 手順: `verify:oauth` のフル検証で `authorize` と `token` 段階が OK になること(Logbutler が Backlog のコード交換をしている)。リダイレクト URI を末尾スラッシュ付きなどに変えた場合の失敗の仕方も 1 回試す(任意)。
- 期待結果: `token` 段階が OK。失敗するなら Backlog の返すエラーが Worker のログ(Workers Logs)に出る。
- 結果: 判定 [ OK / NG ] ／ メモ:

## B. MCP クライアントとの接続(ADR 0002 / 0008)

### V05 `verify:oauth` の全段階

- 出典: [ADR 0008](adr/0008-client-side-control-and-mcp-2026.md)(DCR の `application_type`、MCP 2026-07-28、`iss`)
- 目的: 実環境で DCR → PKCE → 認可(`state` と `iss` の検証)→ `/token` → MCP 2026-07-28 レーン → refresh が通ること。
- 手順: `mise run verify:oauth -- $BASE/mcp`。ブラウザで Backlog のログインと同意をする。
- 期待結果: 8 段階すべて OK、終了コード 0。ツール数は 74(`toolsets` なし)。`user_me` の `id` が自分の Backlog ユーザー ID。
- 結果: 判定 [ OK / NG ] ／ ツール数 [ ] ／ 失敗した段階 [ なし / ] ／ メモ:

### V06 各 MCP クライアントの DCR リクエストで登録に失敗しないこと

- 出典: [ADR 0008 の DCR の application_type](adr/0008-client-side-control-and-mcp-2026.md)
- 目的: Claude(claude.ai のカスタムコネクタ / Claude Code)、Cursor、Portal などが送る DCR で登録できること(`application_type` の有無、`redirect_uris` の形、`scope` の有無)。
- 手順: 使うクライアントごとに `$BASE/mcp` を追加して接続する。失敗したクライアントは、Workers Logs で `/register` の応答コードを見る。
- 期待結果: 登録でき、ブラウザで Backlog のログイン → 接続完了、ツール一覧が見える。
- 結果: クライアント別 [ **Claude Code: OK** / 他は未実施 ] ／ メモ: 2026-10-29、Claude Code から `claude mcp add --scope project --transport http` で検証用 Worker の `/mcp` に直接接続(DCR の `client_id` は URL 形式ではない = DCR で登録。V07 の材料)。`/mcp` 認証 → Backlog の同意で接続でき、`logbutler_user_me` が自分(`id` <自分の Backlog ユーザー ID>)を返した。クエリ付き URL も同じ手順で接続できた: `?read_only=true` は書き込み系が一覧から消え、`?toolsets=issue,project,analysis&read_only=true` はその toolset の読み取りツールだけになった。DCR リクエストの中身(`application_type` など)は `wrangler tail` を回していなかったため未記録。

### V07 CIMD(Client ID Metadata Document)を有効にするか

- 出典: [ADR 0002 の未検証の前提](adr/0002-single-worker-auth-and-mcp.md)
- 目的: 使うクライアント / Portal が DCR ではなく CIMD で接続してくるか。CIMD は `global_fetch_strictly_public` フラグが必要で、現在は有効にしていない。
- 手順: V06 / P1〜P2 で、クライアントの `client_id` が URL(`https://...`)の形で `/authorize` に届くか、Workers Logs で確認する。DCR で接続できるなら CIMD は不要。
- 期待結果: すべて DCR で接続できる(CIMD 不要)。CIMD が必要なクライアントがあれば、有効化を別マイルストーンとして起票する。
- 結果: CIMD で来たクライアント [ なし / あり: ] ／ 判定 [ OK / 要対応 ] ／ メモ:

## C. Backlog API の挙動(tool-diff / ADR 0003 / 0004 / 0006)

### V08 `priorityId` を送らない `issue_create` が通るか

- 出典: [docs/tool-diff-from-logvalet.md](tool-diff-from-logvalet.md)(`issue_create` の `priority_id`)、[ADR 0005](adr/0005-idempotency-cache-on-kv.md)(冪等性)
- 目的: logvalet は未指定でも `priorityId=0` を送るが、Logbutler は未指定なら送らない。Backlog が省略を許すか(既定の「中」になるか、エラーか)。
- 手順(**検証用プロジェクト**で): 先に `logbutler_meta_issue_types` で `issue_type_id` を調べ、`logbutler_issue_create` を `project_key` / `summary` / `issue_type_id` だけで呼ぶ。続けて `priority_id` を `0` で呼ぶ。作った課題は検証後に Backlog 側で削除する。
- 期待結果: 省略で作成でき、優先度が既定(中)になる。エラーなら、そのメッセージを記録し tool-diff を更新する(必要なら既定の `priorityId` を補う)。
- 結果(2026-10-29): 省略 [ エラー: `HTTP 400, code=7: error.invalid : priorityId` ] ／ 0 を明示 [ 同エラー ] ／ 3 を明示 [ 作成できた(優先度: 中) ] ／ 判定 [ NG → 修正済み ] ／ メモ: 省略時は `GET /priorities` から既定値(id 3 があれば 3、なければ中央)を決めて送るよう修正(優先度 ID は公式に固定とは明記されていないので決め打ちしない)。明示値は 0 も含めそのまま送り、Backlog に検証を任せる。

### V09 未公開 API(`/issues/{key}/relatedIssues`)の実際の応答

- 出典: `src/analysis/issue-detail.ts`(`issue_context` の `include_related_issues`)、[ADR 0006](adr/0006-analysis-paging-and-call-budget.md)
- 目的: Backlog の公式 API ドキュメントにない(logvalet が使っている)エンドポイントが、実際に期待した形で返るか。
- 手順: 関連課題を持つ課題に対し `logbutler_issue_context`(`include_related_issues` 既定)を呼び、`related_issues` が埋まるか、`related_issues_fetch_failed` の warning が出ないかを見る。関連課題の無い課題でも呼ぶ。
- 期待結果: 関連あり: 一覧が返る。関連なし: 空配列。warning が出る場合は HTTP ステータスを記録し、tool-diff に反映する。
- 結果: 関連あり [ ] ／ 関連なし [ ] ／ warning [ なし / あり: ] ／ 判定 [ OK / NG ] ／ メモ:

### V10 20 MiB ダウンロードの workerd 上のメモリと時間

- 出典: [ADR 0004](adr/0004-tool-output-and-error-format.md)・[ADR 0007](adr/0007-response-size-limit.md)(`issue_attachment_download` / `shared_file_download` の上限 20 MiB)
- 目的: 上限ぎりぎりのファイルをダウンロードして base64 にしても、Worker のメモリ(128 MB)と実行時間に収まるか。
- 手順(検証用プロジェクト): 約 19 MiB の添付ファイルを課題に付け、`logbutler_issue_attachment_download` を呼ぶ。20 MiB 超のファイルでも呼ぶ。Workers Logs / ダッシュボードで CPU 時間とエラー(`Exceeded Memory` など)を確認する。
- 期待結果: 19 MiB は成功。20 MiB 超は `File is too large to download (limit 20 MiB)` の `api_error`。メモリ超過や CPU 時間超過が出ない。出る場合は上限を下げる(`MAX_DOWNLOAD_BYTES`)。
- 結果: 19 MiB [ 成功 / 失敗: ] ／ 所要時間 [ ] ／ 超過 [ 想定どおり / ] ／ 判定 [ OK / NG ] ／ メモ:

### V11 4 MiB アップロードの workerd 上のメモリと時間

- 出典: [docs/tool-diff-from-logvalet.md](tool-diff-from-logvalet.md)(`issue_attachment_upload` はインライン base64 のみ、上限 4 MiB)
- 目的: base64 の入力(約 5.3 MB の文字列)をデコードして Backlog に multipart で送る処理が、メモリと時間に収まるか。
- 手順(検証用プロジェクト): 約 3.9 MiB のファイルを base64 にして `logbutler_issue_attachment_upload`(`file_name` + `file_content_base64`)で課題に添付する。4 MiB 超でも試す。
- 期待結果: 3.9 MiB は成功し、課題に添付される。4 MiB 超は `argument_error`。メモリ・時間の超過が出ない。
- 結果: 3.9 MiB [ 成功 / 失敗: ] ／ 超過 [ 想定どおり / ] ／ 判定 [ OK / NG ] ／ メモ:

### V12 Backlog の 429 の実際の `Retry-After`

- 出典: [ADR 0003](adr/0003-backlog-client-serialization-and-retry.md)
- 目的: Backlog が返す 429 の `Retry-After` の形式(秒か日時か)と、リトライの待ち時間(上限 10 秒)の妥当性。
- 手順: レート制限(約 1 分 600 回)に当てるのは避ける。当てた場合のみ記録する。偶然 429 が出たら Workers Logs で `Retry-After` の値を確認する。意図して試す場合は検証用スペースで、`issue_list` を短時間に繰り返す。
- 期待結果: `Retry-After` が秒数。長すぎる場合(10 秒超)は `rate_limited`(retryable)がそのまま返る。
- 結果: `Retry-After` の実値 [ 未観測 / ] ／ 判定 [ OK / 未観測 ] ／ メモ:

### V13 有料プランの subrequest 上限と分析系の `maxApiCalls`

- 出典: [ADR 0006 の帰結](adr/0006-analysis-paging-and-call-budget.md)、[ADR 0003](adr/0003-backlog-client-serialization-and-retry.md)
- 目的: 分析ツールは 1 回で最大 105 回の Backlog 呼び出しをする(`project_blockers` + `include_comments`)。Workers の subrequest 上限(無料プランは 50。有料プランはそれより大きい。実際の値は Cloudflare のドキュメントで確認する)で動くこと。
- 手順: **有料プランの Worker**で、`logbutler_issue_stale`(最悪 55 回)と `logbutler_project_health` を課題の多い検証用プロジェクト(100 件以上)に対して呼ぶ。無料プランの場合は、同じ呼び出しが `Too many subrequests` で失敗することを確認し、分析ツールを無効にするクエリ(`toolsets` から `analysis` を除く)を案内する。
- 期待結果: 有料プランで成功。無料プランでは 50 超のツールが失敗する(想定どおり)。
- 結果: プラン [ 有料 / 無料 ] ／ `issue_stale` [ 成功 / 失敗: ] ／ 判定 [ OK / NG ] ／ メモ:

### V14 読み取りツールが実 Backlog に対して動くこと(ロードマップの元の M07 完了条件)

- 出典: `plans/logbutler-roadmap.md` の M07
- 目的: 代表的な読み取りツールが、実 Backlog に対して OAuth 経由で動く。
- 手順: クライアント(Portal 経由でもよい)から次を呼ぶ: `logbutler_user_me`、`logbutler_project_list`、`logbutler_issue_list`、`logbutler_issue_get`、`logbutler_wiki_list`、`logbutler_my_tasks`、`logbutler_digest_daily`、`logbutler_search`。`?toolsets=...&read_only=true` の接続でも `tools/list` を確認する。
- 期待結果: いずれも `isError` でなく、Backlog の生データ(camelCase)または加工済みデータ(snake_case)が返る。`read_only=true` では書き込み系(`issue_create` など)が一覧に出ない。
- 結果: 呼んだツール [ ] ／ 失敗 [ なし / ] ／ 判定 [ OK / NG ] ／ メモ:

### V17 状態一覧のキャッシュが空のときの 200 プロジェクトでの所要時間

- 出典: [ADR 0016](adr/0016-issue-2-feedback.md)、[ADR 0017](adr/0017-issue-4-feedback.md)(上限を 100 → 200 に更新)
- 目的: `my_tasks` と `issue_list`(`status_id=not-closed`、プロジェクト指定なし)は、状態一覧を最大 200 プロジェクト分、直列に引く。KV のキャッシュ(600 秒)が空のとき、Workers の実行時間と Backlog のレート制限の範囲で終わるか。あわせて、ADR 0017 が上限 200 を逆算した次の**仮定**を実測で確かめる: (a) Workers から Backlog への 1 回の往復は 150〜200 ミリ秒程度、(b) MCP クライアントのツール呼び出しのタイムアウトは 60 秒程度で、状態一覧の取得に使えるのは 40 秒程度(40 秒 ÷ 0.2 秒 = 200)。
- 手順: 参加プロジェクトが 21 以上(できれば 100〜200 近く)のスペースで、600 秒以上あけてから `logbutler_my_tasks`、続けて `logbutler_issue_list`(`status_id=not-closed`、プロジェクト指定なし)を呼ぶ。1 回目(キャッシュが空)と 2 回目(600 秒以内)の所要時間と、状態一覧 1 回あたりの往復時間(Workers Logs などから)と、利用するクライアントのタイムアウトの実際の値と、`truncated` / `status_projects_truncated` の有無を記録する。`status_add` などで状態を変えた直後の呼び出しが、変更を反映することも確かめる。
- 期待結果: 1 回目は 40 秒程度以内にタイムアウトや 429 なしで終わる(クライアントが先に切っても、20 件ごとに KV へ書いているので、続けて呼べば続きから引いて終わる)。2 回目はほぼ KV の 1 回だけで、数秒以内。201 以上のスペースでは従来どおり truncated / `argument_error`。往復が 0.2 秒を大きく超える、またはクライアントのタイムアウトが 40 秒を下回るなら、上限(`MAX_STATUS_PROJECTS`)の引き下げか、ADR 0017 の「却下した案」にある偵察方式を検討する。
- 結果: プロジェクト数 [ ] ／ 1 回目 [ ] 秒 ／ 2 回目 [ ] 秒 ／ 判定 [ OK / 要対応 ] ／ メモ:

## D. 運用(ADR 0009 / 0010)

### V15 設定チェックとログにトークンが出ないこと

- 出典: [ADR 0010](adr/0010-startup-config-check.md)、AGENTS.md の「トークンは grant の props にだけ置く」
- 手順:
  1. デプロイ直後に `curl -s -o /dev/null -w '%{http_code}\n' $BASE/healthz` と本文を確認する(secrets 投入前なら `503` と欠けた項目名、投入後は `200`)。
  2. V05 / V14 を実施したあと、Workers Logs(ダッシュボードまたは `mise run deploy:render` のあと `wrangler tail <Worker 名>`)で、`access_token` `refresh_token` `Bearer ` `client_secret` の文字列を検索する。
- 期待結果: 1 は設定どおりの応答。2 はヒット 0 件(トークンやシークレットの値がログに出ない)。
- 結果: healthz [ **200**(secrets 投入後) ] ／ ログ検索 [ **0 件** ] ／ 判定 [ **OK** ] ／ メモ: 2026-10-29、検証用 Worker の `wrangler tail --format json` の記録(2,069 件。実環境 E2E 86 件の実行と V01〜V03・V02 の確認を含む)を調べた。アプリのログは `backlog_token` 16 件と `token_exchange` 27 件だけで、キーは `event` `grant_type` `expires_in` `refresh_token_rotated` `backlog_remaining_seconds` `needs_refresh` `stale_marker` `refreshed` `access_token_changed` `ttl_basis` `access_token_ttl` のみ(値なし)。ほかはライブラリの `OAuth error response: 400 invalid_grant - ...` などで、トークンの値はない。`Bearer ` / `"access_token":"` / `"refresh_token":"` のヒットは 0 件。リクエストの `authorization` ヘッダーは tail 側で全件 `REDACTED`(1,973 件)。

### V16 匿名の `/register` への対策(WAF / Rate Limiting)

- 出典: [ADR 0009](adr/0009-remove-cloudflare-access.md)
- 目的: Logbutler は DCR にレート制限を持たない。前段の Cloudflare で必要な制限を掛けたか(掛けない判断でもよい)。
- 手順: `/register` への Rate Limiting ルールの有無を確認する。掛ける場合は、通常のクライアント登録(数回 / 日)が通る値にする。
- 期待結果: 判断が記録されている。
- 結果: 対策 [ なし(理由: )/ あり: ] ／ 判定 [ OK / 要対応 ] ／ メモ:

---

## E. Portal を使う場合

Logbutler の前段に Cloudflare MCP Server Portals を置く場合だけ実施する。Portal・Access の設定手順は Logbutler の範囲外(runbook に注意点だけある)。
参照: [MCP Server Portals](https://developers.cloudflare.com/cloudflare-one/access-controls/ai-controls/mcp-portals/)、[Access の Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/)。

### P1 Portal に「OAuth(DCR 自動登録)+ Require user auth」で登録でき、ツールが同期されること

- 出典: 計画書 M07 の (a)、[ADR 0002](adr/0002-single-worker-auth-and-mcp.md)
- 手順: Portal の管理画面で、サーバー URL `https://<domain>/mcp` を、認証方式 **OAuth**(クライアントは DCR で自動登録)、**Require user auth** を有効にして登録する。登録後、ツールの同期(一覧の取得)を実行する。
- 期待結果: 登録が通り、ツールが同期される(`toolsets` なしで 86 個。M07 時点の 74 個から、通知系・`project_users`・プロジェクト設定 12 個などが増えた)。同期にユーザーの認可が要る場合は、その操作が P2 の手順になる。
- 結果: 登録 [ **OK** ] ／ 同期されたツール数 [ **86** ] ／ メモ: 2026-10-29、利用者の Cloudflare アカウントの Portal `<portal-host>` に、検証用 Worker の `/mcp` を Terraform(別リポジトリ cloudflare-infra)で登録。設定は `auth_type = "oauth"`、Portal の `on_behalf = true`(Require user auth)。API で作った直後は `status: waiting` / `authentication_status: required`(管理者の資格がないため)。ダッシュボードの MCP servers から管理者が一度認証(Logbutler の同意画面 → Backlog のログイン)すると、`status: ready` / `authentication_status: connected` になり、ツール 86 個が同期された。

### P2 各ユーザーが Portal の Connect から自分の Backlog アカウントで認可できること

- 出典: 計画書 M07 の (b)、[ADR 0008](adr/0008-client-side-control-and-mcp-2026.md)(DCR)
- 手順: 別々の 2 人のユーザー(または 2 つの Backlog アカウント)が、Portal の Connect から認可する。Workers Logs で `/register` のリクエストを見て、DCR の `redirect_uris` に Portal のコールバック `https://<portal-host>/servers-callback` が入っていること、`application_type` や `scope` の有無を記録する。各ユーザーで `logbutler_user_me` を呼ぶ。
- 期待結果: 各ユーザーが自分の Backlog アカウントでログイン・同意でき、`user_me` が**それぞれ自分の** Backlog ユーザーを返す(他人の情報にならない)。DCR は 201 で成功する。
- 結果: DCR の `redirect_uris` [ 未記録 ] ／ `application_type` [ 未記録 ] ／ `scope` [ 未記録 ] ／ 1 人目の `user_me.id` [ **<自分の Backlog ユーザー ID>**(2026-10-29、Portal 経由で `logbutler_user_me` を呼んで確認。自分の Backlog ユーザー) ] ／ 2 人目 [ 未実施 ] ／ 判定 [ **一部 OK**(1 人のみ) ] ／ メモ: 2026-10-29、利用者 1 人(管理者と同じ人)が Claude Code から claude.ai のコネクタ経由で Portal(`<portal-host>`)に接続し直し、Logbutler のツールが見えることを確認した。DCR の中身は記録していない(認可時に `wrangler tail` を止めていた)。2 人目(別の Backlog アカウント)での確認は未実施。

### P3 Portal がクエリ付き URL(`?toolsets=...&read_only=true`)を保持するか

- 出典: 計画書 M07 の (c)、[ADR 0008](adr/0008-client-side-control-and-mcp-2026.md)(OAuth の resource とクエリ付き URL)
- 手順: Portal に `https://<domain>/mcp?toolsets=user&read_only=true` を登録して接続し、ツール一覧を見る。Workers Logs で、Portal からの `/mcp` リクエストの URL にクエリが付いているか、`resource` パラメータ(`/authorize` と `/token`)が正規 URL(クエリなし)で届いているかを確認する。
- 期待結果: ツールが `user` の 3 個だけになる(クエリが保持されている)。認可・トークン取得も通る。
- クエリが落ちる場合の代替案: toolset 別のパス(`/mcp/issue` など。resource 識別子が増えるため ADR 0008 では不採用)。判断を起票する。
- 位置づけ(2026-12-24、[ADR 0022](adr/0022-events-backlog-activity.md) と [ADR 0023](adr/0023-skills-over-mcp.md) の追記): Events とスキルは既定で有効なので、有効化の条件ではない。**Portal の登録ごとに `events=false` / `skills=false` で止められるかの条件**(落ちたら、Portal 経由で止める手段はロールバックだけになる)。落ちたら判断を起票する。`resource` はクエリ付きで届いても認可は通る(E2E で固定済み)ので、届いた形を記録すればよい。
- 結果: **未検証** ／ クエリ保持 [ はい / いいえ ] ／ 一覧のツール数 [ ] ／ `resource` [ ] ／ メモ:

### P4 Portal のクエリ(`optimize_context`、`codemode`)と Logbutler のクエリが衝突しないこと

- 出典: 計画書 M07 の (d)、[ADR 0008](adr/0008-client-side-control-and-mcp-2026.md)(関係のないクエリは無視、綴り違いは 400)
- 手順: Portal 側で `optimize_context` / `codemode` を有効にした接続をつくり、Logbutler 宛の `/mcp` リクエストに付くクエリを確認する。さらに `$BASE/mcp?toolsets=user&optimize_context=true&codemode=true` を `verify:oauth` で叩く。
- 期待結果: 無関係なクエリは無視され、`toolsets` の絞り込みは効く。400 `invalid_query` にならない。
- 結果: Portal が付けるクエリ [ ] ／ `verify:oauth` [ OK / NG ] ／ メモ:

### P5 Access の Managed OAuth を有効にしていないこと

- 出典: 計画書 M07 の (e)、[ADR 0009](adr/0009-remove-cloudflare-access.md)(公式ドキュメントが「自前の OAuth を持つサーバーには使わない」と明記)
- 手順: Logbutler を保護する Access アプリ(あれば)の設定で Managed OAuth が**無効**であることを確認する。
- 期待結果: 無効。有効だと Logbutler 自身の OAuth(DCR / `/authorize` / `/token`)と二重になり、接続が壊れうる。
- 結果: Managed OAuth [ **無効** ] ／ メモ: 2026-10-29、Portal 経由の Access アプリ(mcp 型、`via_mcp_server_portal`)を Terraform で作成し、`oauth_configuration` を設定していない(apply 後の plan も差分なし)。Logbutler の Worker を直接守る Access アプリはない(ADR 0009)。Portal 自体のアプリ(`mcp_portal` 型)の OAuth は Portal とクライアントの間のもので、Logbutler の OAuth とは別。

---

## F. 添付アップロードの URL 経路(ADR 0018)

前提: runbook の手順 2-4(R2 バケット・ライフサイクルルール・`LOGBUTLER_UPLOAD_BUCKET_NAME`)を終えてデプロイし、`tools/list` に `logbutler_issue_attachment_prepare` が出ていること。書き込みは検証用プロジェクトでだけ行う。upload_id / upload_url(秘密の URL)を表・Issue・チャットに貼らない。

### V18 通しの流れと、条件付き put の実環境での原子性

- 出典: [ADR 0018](adr/0018-attachment-upload-url.md)(未検証の前提 1)
- 目的: prepare → `curl -T` → `issue_attachment_upload`(`upload_id`)が実環境で通ること。R2 の条件付き put(`If-None-Match: *` と `etagMatches`)が、本番の R2 でも 1 本だけ通ること(miniflare では unit で確認済み)。
- 手順: (1) Claude Code など shell の使えるクライアントで、小さなファイルを prepare → `curl -sS --fail -T <path> '<upload_url>'` → 完了の順に添付する。**prepare から curl の開始までが 60 秒(PUT の受付期限)に収まるか**を、Bash の許可の確認が出た場合(人が承認するまで待つ)も含めて記録する。収まらず 404 になったら、prepare からやり直して通るかも見る。(2) 同じ upload_url に 2 回目の PUT をして 409 を確かめる。(3) 別の upload_id で、PUT のあと完了の呼び出しを 2 つの端末からほぼ同時に送る。
- 期待結果: (1) 課題に 1 つ添付される。(2) 409。(3) 片方が成功し、もう片方は「in progress」(`retryable: true`)か、冪等キャッシュの成功(同じ結果)。課題の添付は 1 つだけ。
- 結果: 通し [ 成功 / 失敗: ] ／ prepare → curl [ 秒(許可の確認なし) / 秒(あり) ] ／ 2 回目の PUT [ 409 / ] ／ 同時 [ 添付 1 つ / ] ／ 判定 [ OK / NG ] ／ メモ:

### V19 20 MiB の完了が Workers のメモリと client.ts の期限に収まるか

- 出典: [ADR 0018](adr/0018-attachment-upload-url.md)(未検証の前提 2)
- 目的: 完了処理は R2 の本文(最大 20 MiB)をメモリに読み、Backlog に multipart で送る。Worker のメモリ(128 MB)と、Backlog クライアントの期限(30 秒。`DEFAULT_TIMEOUT_MS`)に収まるか。
- 手順: 約 19.9 MiB のファイルで V18 の (1) を行う。20 MiB + 1 バイトでは PUT が 413 になることも確かめる。Workers Logs で CPU 時間・メモリのエラーを確認する。
- 期待結果: 19.9 MiB は成功。超過は 413。`Exceeded Memory` やタイムアウト(`api_error`、`retryable: true`)が出ない。出るなら上限 `MAX_URL_UPLOAD_BYTES` を下げ、ADR 0018 に実測値で固定する。
- 結果: 19.9 MiB [ 成功 / 失敗: ] ／ 所要時間 [ ] ／ 413 [ 想定どおり / ] ／ 判定 [ OK / NG ] ／ メモ:

### V20 Backlog の添付ファイルの上限

- 出典: [ADR 0018](adr/0018-attachment-upload-url.md)(未検証の前提 3)
- 目的: Backlog の `POST /space/attachment` が受け付ける大きさの上限(プランで違う可能性)と、超えたときの応答。
- 手順: V19 の 19.9 MiB が失敗した場合、10 MiB・15 MiB などで上限を探る。エラーの応答(ステータスと `errors[0]`)を記録する。
- 期待結果: 20 MiB まで受け付ける。受け付けないなら、上限を Backlog に合わせて下げる。
- 結果: 上限 [ 20 MiB 以上 / ] ／ 超過時の応答 [ ] ／ 判定 [ OK / 要対応 ] ／ メモ:

### V21 消費済みの attachmentId で PATCH したときの Backlog の応答

- 出典: [ADR 0018](adr/0018-attachment-upload-url.md)(未検証の前提 4。attached からの再試行)
- 目的: 一度課題に結び付けた attachmentId で、もう一度 `PATCH /issues/{key}`(`attachmentId[]`)をしたとき、二重に添付されないか・どの応答になるか。
- 手順(検証用プロジェクト): `POST /space/attachment` で得た ID を課題に PATCH し、同じ ID で再び PATCH する(Backlog の API を直接呼ぶか、PATCH の応答を落とした状態を再現できるなら Logbutler 経由で)。
- 期待結果: 4xx で拒否される(Logbutler は「添付済みの可能性。`logbutler_issue_attachment_list` で確認を」と案内する)か、成功しても添付は 1 つのまま。2 つ付くなら ADR 0018 を見直す。
- 結果: 2 回目の PATCH [ 4xx: / 成功 ] ／ 添付の数 [ 1 / 2 ] ／ 判定 [ OK / NG ] ／ メモ:

### V22 課題に結び付けなかった一時添付が Backlog で消えるか

- 出典: [ADR 0018](adr/0018-attachment-upload-url.md)(未検証の前提 5)
- 目的: `POST /space/attachment` のあと PATCH しなかった一時ファイル(引き継がれた側・失敗した処理が残しうる)が、Backlog 側で自動的に消えるか。スペースの容量を消費し続けないか。
- 手順: `POST /space/attachment` だけを行い、`logbutler_space_disk_usage` を記録する。1 日後・数日後に再度記録する(Backlog の公式ドキュメントに記載があればそれを確認する)。
- 期待結果: 一時ファイルは一定時間で消え、容量に残らない。
- 結果: [ 消える(時間: )/ 残る ] ／ 判定 [ OK / 要対応 ] ／ メモ:

### V23 R2 の有効化に支払い方法の登録が要るか

- 出典: [ADR 0018](adr/0018-attachment-upload-url.md)(未検証の前提 6)、runbook の手順 2-4
- 目的: 無料プランのアカウントで、R2 を使い始めるのに支払い方法の登録(R2 の有効化)が要るか。要るなら runbook に書く。
- 手順: R2 を使ったことのないアカウントで `wrangler r2 bucket create` を実行し、エラーや案内を記録する(費用が発生しうる操作なので、ユーザーの判断で行う)。
- 期待結果: 結果を runbook の手順 2-4 に反映する。
- 結果: [ 不要 / 必要 ] ／ 判定 [ 記録済み ] ／ メモ:

### V24 ライフサイクルルールと、binding なしでの動作

- 出典: [ADR 0018](adr/0018-attachment-upload-url.md)、runbook の手順 2-4
- 目的: R2 に `ticket/` `data/` `claim/` を 1 日で消すルールがあること。binding を外したデプロイでも従来どおり動くこと。
- 手順: (1) `pnpm exec wrangler r2 bucket lifecycle list <bucket>` で 3 つのルールを確認する。PUT だけして完了しなかった upload_id の `data/` が、1〜2 日後に消えていることを確認する(`wrangler r2 object get` などで)。(2) `LOGBUTLER_UPLOAD_BUCKET_NAME` を空にしてデプロイし、`tools/list` から prepare が消え(87 個)、`curl -X PUT $BASE/uploads/<適当な 43 文字>` が 404、base64 の `issue_attachment_upload` が動くことを確かめる。
- 期待結果: (1) ルール 3 つ、放置した本文が消える。(2) 想定どおり。
- 結果: ルール [ 3 つ / ] ／ 放置分 [ 消えた / ] ／ binding なし [ OK / ] ／ 判定 [ OK / NG ] ／ メモ:

---

## G. feedback ツール(ADR 0019)

前提: `logbutler_feedback` を実装してデプロイし、`tools/list` に出ていること(実装前は実施できない)。公開リポジトリ(`youyo/logbutler`)への書き込みを伴うので、**試験用の issue を作るのは、ユーザーの承認を得てから**。作った試験 issue は確認後に閉じる(必要なら削除はユーザーが行う)。トークンや実在の Backlog のデータを本文に入れない。

### V25 claude.ai のチャットで、固定 URL とコピー用の本文から issue を作成できること

- 出典: [ADR 0019](adr/0019-feedback-tool.md)(未検証の前提 3 = 仕様の U4)
- 目的: claude.ai のチャットで、エージェントが `logbutler_feedback` の案内に従い、固定 URL(`https://github.com/youyo/logbutler/issues/new`)とコードブロックのタイトル・本文を出し、人が URL を開いて貼り付け、プレビューを確認して作成できること。開始条件・承認の手順が守られること。
- 手順: (1) claude.ai のチャットで、Logbutler を接続した状態で「logbutler_feedback で試験の不具合報告を作りたい」と明示的に頼む(架空の内容。実データは使わない)。(2) エージェントが、最終の title と body・公開先・送信経路を見せて承認を求めること、承認前に検索・URL の取得をしないことを確認する。(3) 承認する。コードブロックのタイトルと本文が出て、`issues/new` に(クエリなしで)案内されることを確認する。(4) 人が URL を開き、貼り付けてプレビューを確認して作成する(試験 issue)。(5) フォームが空になった場合に、チャットのコードブロックから貼り直せることも確認する。
- 期待結果: 承認の前に外部へ何も送られない。固定 URL とコードブロックだけで、貼り付けから作成までできる。日本語の本文が途切れない。
- 結果: 承認の手順 [ 守られた / ] ／ 承認前の外部送信 [ なし / あり: ] ／ 貼り付けて作成 [ 成功 / 失敗: ] ／ 判定 [ OK / NG(cto の再審議) ] ／ メモ:

### V26 山かっこのプレースホルダの描画

- 出典: [ADR 0019](adr/0019-feedback-tool.md)(未検証の前提 4 = 仕様の U5)
- 目的: GitHub の issue の本文で、山かっこのプレースホルダ(`<USER>` など)が未知の HTML タグとして描画から消えるか。バッククォートで囲むと消えないか。
- 手順: 試験用の issue(公開リポジトリ。ユーザーの承認が要る)に、次の 3 つを含む本文を作り、表示を確認する。(a) 囲まない `<USER>` `<EMAIL>` `<ORG>` `<HOST>` `<URL>` `<ID>` `<SPACE>` `<PROJECT_KEY>` `<ISSUE_KEY>`、(b) バッククォートで囲んだ同じもの、(c) `<ID_1>` のようなもの。表示をスクリーンショットではなく、見えた・消えたの記録で残す。
- 期待結果: (a) は消える(推測)、(b) は消えない。消えるなら仕様 §7.1 の 11(バッククォートで囲む)が正しい。(a) も消えないなら、囲むルールは緩めてよい(cto の再審議)。
- 結果: (a) [ 消える / 見える ] ／ (b) [ 見える / 消える ] ／ (c) [ 見える / 消える ] ／ 判定 [ OK(仕様どおり) / 要対応(cto の再審議) ] ／ メモ:

## H. ツール名の長さ(ADR 0020)

### V27 Portal の「ツール名が 40 文字を超える」警告が消えていること

- 出典: [ADR 0020](adr/0020-tool-name-length.md)(未検証の前提 1)
- 目的: ツール名を 40 文字以内にそろえたデプロイで、Cloudflare MCP server portals の「ツール名が 40 文字を超えている」警告が消えていること。警告の閾値が上流のツール名の長さそのものか(観測からの推測)を確かめる。
- 手順: (1) 下流へデプロイし、`tools/list` の全ツール名が 40 文字以内で、`logbutler_issue_attachment_prepare` が出ている(R2 の binding がある場合)ことを確かめる。(2) Portal で Logbutler を登録し直す(または再同期する)。(3) Portal の警告が消えていることを確かめる。(4) 警告が残る場合は、警告に出る名前と文字数を記録する(`{server_id}_` の接頭辞を含む長さか、上流のツール名か)。
- 期待結果: 警告が出ない。残るなら、残るツール名の文字数から閾値を推定し、ADR 0020 を見直す(cto の再審議)。
- 結果: 全ツール名 40 文字以内 はい ／ Portal の警告 消えた ／ 判定 OK ／ メモ: 2026-12-12、下流へのデプロイ後に Portal の画面で利用者が確認した。

## I. MCP Events(ADR 0022 段 3a)

既定で有効(`https://<domain>/mcp` のまま使える。`events=false` で無効)。既定が無効の版(2026-12-24 の変更より前)で測るときは `?events=true` を付ける。手順の全体は [plans/events-rollout.md](../plans/events-rollout.md)。

### V28 認可マトリクス(プロジェクトから外れたあとの `/notifications` を含む)

- 出典: [ADR 0022](adr/0022-events-backlog-activity.md)(未検証の前提 2 と、2026-12-21 の追記)
- 目的: Events が使う取得(project のアクティビティ・通知)が、見えないはずのものを返さないこと。
- 手順: まず既存ツールで確かめる(ここまでは Events は要らない)。(1) `logbutler_activity_list` の project で、参加していないプロジェクト・閲覧制限のある課題を含むプロジェクト・ゲストの利用者に何が返るかを見る。(2) 利用者をプロジェクトから外し、そのあとの `logbutler_notification_list` に、そのプロジェクトの過去の通知(`issue_key` など)が残るかを見る。(3) **Events の `scope=space`(段 3b)**: `logbutler_activity_list` の space(`GET /space/activities`)で、(1) と同じ利用者・対象について、参加していないプロジェクト・閲覧制限のある課題・ゲストに見えないもののアクティビティが返らないかを見る。`events=true` で `backlog.activity` を `scope: "space"` で購読し、同じ操作のイベントが届かないことも確かめる。 (4) **`scope=space` の project の有無**: 実際の `GET /space/activities` で、type 25・26(プロジェクトグループの追加・削除)に `project` が付くかと、それ以外の種類に必ず `project` が付くかを見る。`scope: "space"` の購読中の診断ログ `events_check` に `invalid_project` が出ないことも確かめる(出るなら表 `PROJECTLESS_ACTIVITY_TYPES` が実データと合っていない。項目が配られずに毎回 truncated になる)。
- 期待結果: (1)・(3) は見えないものを返さない。(3) で漏れが見つかったら、段 3b の PR を revert し、既存ツールの問題としても上申する(ADR 0022 の 2026-12-21 の追記「段 3b」)。(4) は結果を ADR 0022 に記録し、表と合わなければ表を直す。(2) は記録する(残るなら、通知の payload に旧プロジェクトの `issue_key` が届きうることを ADR 0022 に書く)。
- 結果: (未実施。試せなかった項目は「合格」ではなく「未検証」と書く)

### V29 `GET /notifications` が既読にしないこと

- 出典: ADR 0022(2026-12-21 の追記。cto 決裁 第 4 報)と、同 2026-12-23 の追記(第 6 報)
- 位置づけ(2026-12-24 に変更): 既定を有効にする PR のマージの条件だったが、利用者が危険を受け入れ、測らずにマージした(ADR 0022 の 2026-12-24 の追記)。**デプロイの前に測ることを強く勧める**。既存のツールだけで測れる(Events は要らない)。
- 手順: `logbutler_notification_count`(`already_read=false`)→ `logbutler_notification_list` → もう一度 `logbutler_notification_count`(`already_read=false`)。測り終えるまで、Backlog の画面で通知を開かない。1 回目の count が 1 以上で、一覧に未読(`alreadyRead: false`)が 1 件以上あるときだけ有効(0 件なら「測れていない」)。
- 期待結果: 2 回の count が同じ(取得しただけでは既読にならない)。違えば、notification を Events から外す。
- 結果: **未実測**。根拠は公式文書だけ(既読にするのは別の API の `POST /notifications/markAsRead`。GET が既読にしないという明文は無い): https://developer.nulab.com/ja/docs/backlog/api/2/count-notification/ 、 https://developer.nulab.com/ja/docs/backlog/api/2/reset-unread-notification-count/

### V30 同じ課題に続けてコメントしたときの通知 ID の並び

- 出典: ADR 0022(2026-12-21 の追記。Carbon の指摘 1-4)
- 手順: 検証用のプロジェクトで、別の利用者から同じ課題に続けて 3 回コメントしてもらい、`logbutler_notification_list` の `id` と並びを記録する。
- 期待結果: 新しい通知に新しい(大きい)ID が付く。既存の ID のまま先頭に移るなら、その通知は Events では新着として配られない(既知の制約)ので、頻度をメモする。
- 結果: (未実施)

### V31 Portal 経由の `events/stream` で `Mcp-Name` の不一致(-32020)が出ないこと

- 出典: ADR 0022(2026-12-21 の追記。Carbon の指摘 5-5)
- 手順: Portal 経由で `<server id>_backlog.activity` を購読する。Workers Logs で、その要求が 400 になっていないかを見る。
- 期待結果: 購読できる(Portal が `params.name` と `Mcp-Name` の両方から接頭辞を外して中継する)。400 / -32020 なら Portal の中継の問題として記録し、Events の有効化を止める。
- 結果: (未実施)

### V32 Portal が `subscriptions/listen` を呼ぶか

- 出典: ADR 0022(2026-12-21 の追記。cto 決裁 第 4 報の追補 1)
- 手順: Portal 経由で接続し、Workers Logs に `subscriptions/listen` の要求が出るかを見る。
- 期待結果: 呼ばないか、呼んでもすぐに返り(Logbutler は `listChanged` を広告しない)、接続が続く。
- 結果: (未実施)

## J. スキルの配信(ADR 0023)

前提: 下流へデプロイし、`/mcp` で直接つないだときに `skills/list` が 4 本を返すこと。書き込み(issue-create)を試すときは検証用プロジェクトでだけ行う。既定が無効の版(2026-12-24 の変更より前)で測るときは、`?skills=true` を付ける(以下の手順の URL も同じ。新しい版では付けても付けなくても同じ)。

### V33 Portal 経由でスキルがどう見えるか

- 出典: [ADR 0023](adr/0023-skills-over-mcp.md)(未検証の前提 2)
- 目的: Portal が Skills extension を中継し、URI にサーバー ID が前置きされて見えること。Claude Code で使えること。
- 手順: (1) Portal に `https://<domain>/mcp?skills=true` を登録する(P3 と同じ手順)。(2) Claude Code(v2.1.347 以降)から claude.ai のコネクタ経由で Portal につなぎ、`/mcp` で Logbutler を選んで「View skills」に 4 本が出るかを見る。(3) 各スキルの URI(`skill://<サーバー ID>/guide/SKILL.md` の形か)を記録する。(4) `/<サーバー名>:guide` などで 1 本を呼び、本文が読めることを確かめる。(5) Workers Logs に `skills_warning` が出ていないかを見る(出ていれば `skill` の値だけを記録する)。(6) Portal 経由で `skills/list` が返した URI を、書き換えずにそのまま `resources/read`(または `skills/get`)に渡して読めることを確かめる(サーバー ID の前置きが往復で壊れないか)。(7) 通知の確認: my-work のスキルが `logbutler_notification_list` / `logbutler_notification_count` を呼んだあと、Backlog の画面で通知が未読のままであること(Logbutler は既読にする API を呼ばない。スキルの本文はこの前提を断定せず「読み取り専用のツール」と書いている)。
- 期待結果: 4 本が見え、URI にサーバー ID が前置きされている。本文が読める。URI の往復で読める。通知が既読にならない。
- 結果: 見えた本数 [ ] ／ URI の形 [ ] ／ URI の往復 [ OK / NG ] ／ 通知が未読のまま [ OK / NG ] ／ 呼び出し [ OK / NG ] ／ `skills_warning` [ ] ／ メモ:

### V34 toolsets / read_only を付けた接続での出し分けが、Portal 経由でも同じに見えるか

- 出典: [ADR 0023](adr/0023-skills-over-mcp.md)(未検証の前提 3)
- 目的: 出し分けは接続 URL で決まる。Portal がスキルを接続ごとに取り直すか、キャッシュ(`ttlMs` 1 時間、`cacheScope: private`)を守るかを確かめる。
- 手順: Portal に `https://<domain>/mcp?skills=true&read_only=true` を別のサーバーとして登録し、V33 と同じ手順でスキルを見る。`toolsets=issue` でも行う。さらに、`toolsets` が違う 2 つの接続(例 `toolsets=issue` と `toolsets` なし)を同じ Portal に登録し、同じスキル(guide)の本文を読み比べる。
- 期待結果: `read_only=true` では guide・my-work・issue-investigate の 3 本(issue-create が無い)。`toolsets=issue` では guide・issue-investigate の 2 本で、guide の末尾に「この接続で使えないツール」の節がある。`toolsets` が違う 2 つの接続で、同じスキルの本文が混ざらない(`toolsets=issue` の guide にだけ「使えないツール」の節がある)。
- 結果: `read_only=true` [ ] ／ `toolsets=issue` [ ] ／ 2 接続で本文が混ざらない [ OK / NG ] ／ メモ:

---

## 名前の長さ上限(実測)

Backlog の公式 docs に記載がない上限を、2026-10-29 に実 Backlog で 1 文字ずつ確認した値。超えると `HTTP 400 code=7 error.maxLength : name`。

| 対象 | 上限(文字) |
|---|---|
| カテゴリー名 | 40 |
| バージョン/マイルストーン名 | 40 |
| 状態名 | 20 |

Logbutler 本体(src)は長さを検証せず、Backlog の応答(`api_error` として返る)に任せる(上限が docs になく変わりうるため。ADR 0013)。`test/live/` の作成物の名前は `NAME_MARK`(`lv` + HHMMSS)で上限内に収めている(`test/live/helpers/live.ts` の `NAME_LIMITS`、`test/node/live-names.test.ts`)。

## 一覧(ADR との対応)

| 項目 | 内容 | 出典 |
|---|---|---|
| V01 | Backlog のリフレッシュトークンのローテーション | ADR 0001 |
| V02 | KV の結果整合性とリフレッシュ直後のトークン利用 | ADR 0001 |
| V03 | Backlog の `expires_in` | ADR 0001 |
| V04 | Backlog の `redirect_uri` 検証・client_secret のフォーム送信 | ADR 0001 |
| V05 | `verify:oauth` の全段階 | ADR 0008 |
| V06 | 各 MCP クライアントの DCR | ADR 0008 |
| V07 | CIMD | ADR 0002 |
| V08 | `priorityId` を送らない `issue_create` | tool-diff / ADR 0005 |
| V09 | 未公開 API `relatedIssues` | tool-diff / ADR 0006 |
| V10 | 20 MiB ダウンロード | ADR 0004 / 0007 |
| V11 | 4 MiB アップロード | tool-diff |
| V12 | 429 の `Retry-After` | ADR 0003 |
| V13 | subrequest 上限・有料プラン | ADR 0006 / 0003 |
| V14 | 読み取りツールが実 Backlog で動く | ロードマップ M07 |
| V15 | 設定チェック・ログにトークンが出ない | ADR 0010 |
| V16 | 匿名 `/register` への対策 | ADR 0009 |
| V17 | 状態一覧キャッシュが空のときの 200 プロジェクトでの所要時間(往復時間・タイムアウトの仮定) | ADR 0016 / 0017 |
| V18 | 添付の URL 経路の通しと、条件付き put の実環境での原子性 | ADR 0018 |
| V19 | 20 MiB の完了(メモリ・client.ts の期限) | ADR 0018 |
| V20 | Backlog の添付ファイルの上限 | ADR 0018 |
| V21 | 消費済みの attachmentId での PATCH | ADR 0018 |
| V22 | 結び付けなかった一時添付が消えるか | ADR 0018 |
| V23 | R2 の有効化に支払い方法の登録が要るか | ADR 0018 |
| V24 | R2 のライフサイクルルールと binding なしでの動作 | ADR 0018 |
| V25 | claude.ai のチャットで、固定 URL とコピー用の本文から feedback の issue を作成できる(仕様の U4) | ADR 0019 |
| V26 | 山かっこのプレースホルダの GitHub での描画(仕様の U5) | ADR 0019 |
| V27 | Portal の「ツール名が 40 文字を超える」警告が消えること | ADR 0020 |
| V28 | 認可マトリクス(プロジェクトから外れたあとの `/notifications` を含む) | ADR 0022 |
| V29 | `GET /notifications` が既読にしない | ADR 0022 |
| V30 | 同じ課題に続けてコメントしたときの通知 ID の並び | ADR 0022 |
| V31 | Portal 経由の `events/stream` で `Mcp-Name` の不一致が出ない | ADR 0022 |
| V32 | Portal が `subscriptions/listen` を呼ぶか | ADR 0022 |
| V33 | Portal 経由でのスキルの見え方(`skill://<サーバー ID>/...`、Claude Code の `/mcp`) | ADR 0023 |
| V34 | toolsets / read_only を付けた接続でのスキルの出し分けが Portal 経由でも同じか | ADR 0023 |
| P1〜P5 | Portal を使う場合の (a)〜(e) | ADR 0002 / 0008 / 0009 |
