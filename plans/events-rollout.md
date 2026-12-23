# Events(Backlog アクティビティの push)を本番に入れる手順(下流リポジトリ向け)

2026-12-20、logbutler-lead。根拠: ADR 0022、cto 決裁 第 1〜3 報、Sol の意見。2026-12-23 に、cto 決裁 第 6 報で P3・V29 の位置づけと有効化の順番を直した(ADR 0022 の同じ日の追記)。
本番のデプロイ・有効化・ロールバックは、利用者(運用者)が行う。開発側(upstream)は PR のマージまで。
各段の PR がマージされたら、その段の手順を `docs/runbook.md` に移す(cto の条件)。このファイルは全体の段取り。

## 全体の流れ
| 順 | やること | 誰が | ゲート(通らなければ止める) |
|---|---|---|---|
| 0 | 復旧の準備と、自動デプロイを止める手段の確認 | 運用者 | 戻し先の版と、Deploy を止める手順・権限がある |
| 1 | 段 1(ハンドラ移行)を下流にデプロイ | 運用者 | 段 1 の確認リスト |
| 2 | P3(Portal がクエリ付き URL を保持するか)を測る | 運用者 | **Portal 経由で `events=true` / `skills=true` を付ける前の必須の確認**(マージの条件ではない)。落ちたら Portal 経由では有効化せず、開発側が再上申する。直接の接続だけで使うなら対象外 |
| 3 | 認可マトリクスと V29(既存ツールで。opt-in なし) | 運用者 | 見えないものが返らない。返るなら Events は保留。**V29 は `backlog.notification` を購読する前の必須の確認** |
| 4 | 段 2(SDK server / core 2.6.0、agents を外す)をデプロイ。2 週間ルールの例外で即導入(利用者の承認、2026-12-21。範囲は 2.6.0 だけ、以後の版は通常どおり 2 週間待つ) | 運用者 | 段 1 と同じ確認リストをやり直す。**2026-12-31 に見直す**(advisory・npm の deprecated・後続版を確認し、2.6.0 に影響するものが出ていたら段 1 の版〈2.3.1〉へ戻す。手順は ADR 0022 の 2026-12-21 の追記) |
| 5 | 段 3(Events。既定は無効)をデプロイ | 運用者 | 段 1 の確認リスト(クエリなしで変化が無いこと) |
| 6 | 運用者だけが、opt-in を 1 つずつ付けて確かめる(`skills=true` → `backlog.activity` → `backlog.notification` → `scope=space`) | 運用者 | 手順 6 の確認リスト。前のものが通るまで次へ進まない |
| 7 | 全員向けの Portal 登録の URL に `events=true` を付ける | cloudflare-infra(leader 経由) | 6 がすべて通っている。運用者の承認を別に取る |

段ごとに別の PR・別のデプロイにする(不具合が出たとき、どの段が原因かを切り分けるため)。

## 0. 復旧の準備(段 1 の前に 1 回)
- 今動いている版を控える: `wrangler deployments list --name <Worker 名>`(戻し先の version ID)と、下流の main のコミット SHA
- **自動デプロイを止める手段を確かめる**: 下流の `Deploy` ワークフローは main への push で動く(`.github/workflows/deploy.yml`)
  - 止める: `gh workflow disable Deploy -R <下流>`
  - 再開: `gh workflow enable Deploy -R <下流>`
  - 実行する人に、この権限があることを確かめる
- upstream の取り込みを自動化している場合(自動マージなど)は、その止め方も控える
- **`wrangler rollback` では下流の main は戻らない**。ロールバックのあとに main へ push すると、問題のある版が再びデプロイされる。戻すときは必ず「Deploy を止める → rollback → main を revert → Deploy を再開」の順にする(下の「止め方」)

## 1. 段 1 / 段 2 / 段 3 のデプロイ(共通)
1. upstream の該当 PR のマージを、下流に取り込む(いつもの upstream の取り込み手順)
2. 下流の main に入ると Deploy が動く(lint → test → 設定の生成 → `wrangler deploy`)。手動なら Actions の `Deploy` を workflow_dispatch で実行する
3. デプロイ直後に確認リストを通す。どれか 1 つでも通らなければ、下の「止め方」で戻す

### 確認リスト(段 1・段 2・段 3 のデプロイ直後)
全ツールの共通経路が変わるので、`/healthz` だけでは合格にしない。
- [ ] `curl -s https://<domain>/healthz` が 200 `{"status":"ok"}`
- [ ] `mise run verify:oauth -- https://<domain>/mcp` が通る(新しい認可)
- [ ] 既存のクライアント(Claude など)が、再認可なしに使い続けられる。トークンの期限が切れたあとも、更新して使える
- [ ] 未認証で `/mcp` を叩くと 401 と `WWW-Authenticate` が返る
- [ ] ツール一覧が前と同じ数で出る。`?toolsets=user&read_only=true` を付けると絞られる
- [ ] 読み取りツール(`logbutler_issue_list` など)と、書き込みツール 1 つ(確認用の課題に限る)が動く
- [ ] Workers Logs で、デプロイ前と比べてエラー率・応答時間・認証の失敗が増えていない。観測は 1 時間以上(運用者が決めた期間)
- [ ] 段 3 のときだけ: opt-in を付けない接続では、何も変わらない(capability に `events` も `skills` も出ない)

## 2. P3: Portal がクエリ付き URL を保持するか(段 1 のあと)
- 手順は `docs/manual-verification.md` の P3。既存のクエリ `?toolsets=user&read_only=true` で、Events のコードが無くても測れる
- Portal 経由で opt-in を付ける前に必ず行う(2026-12-23 に、マージの条件からここへ移した)。直接の接続だけで使うなら飛ばしてよい
- **これは予備の判定**。Events の購読でも保持されるかは、手順 6 で `events=true` を使って改めて確かめる
- 落ちるなら、Portal 経由では有効化せず、開発側に知らせる(代替は作らずに再上申する決まり)。直接の接続では使える

## 3. 認可マトリクス(段 1 のあと。既存ツールで測れる)
- 既存ツール `logbutler_activity_list`(scope=project と scope=space の両方。space は Events の `scope=space` を使う前の必須の確認)で、次の利用者・対象に何が返るかを確かめる
  - 参加していないプロジェクト
  - 閲覧制限のある課題を含むプロジェクト
  - ゲストの利用者
  - プロジェクトから外れたあとの `logbutler_notification_list`(`/notifications`)に、そのプロジェクトの過去の通知が残るか(ADR 0022 の追記。V28)
- 通知の既読(V29。`backlog.notification` を購読する前の必須の確認): 手順は `docs/manual-verification.md` の V29。未読の件数が減ったら、notification は購読せずに開発側に知らせる。測れていなければ、手順 6 の notification を飛ばす
- `logbutler_activity_list` の space で、type 25・26 に `project` が付くかと、それ以外に必ず付くか(V28 の手順 (4))
- 同じ課題に続けてコメントしたときの通知 ID の並び(V30)
- アカウントが要る(非参加の利用者・閲覧制限の対象外の利用者・ゲスト)
- 見えないはずのものが返ったら、Events は保留にして開発側に知らせる(既存ツールの問題としても上申する)
- 試せなかった項目は「合格」ではなく「未検証」として記録する。**未検証の利用者・対象には広げない**
- 結果は `docs/manual-verification.md` に記録する

## 6. 運用者だけで、1 つずつ確かめる(段 3 のあと)
- 次の順に 1 つずつ試す。前のものが通るまで、次へ進まない
  1. `skills=true`(`skills/list` が 4 本。Portal 経由なら `docs/manual-verification.md` の V33・V34 も)
  2. `events=true` で `backlog.activity` の `scope=project`(プロジェクト 1 つ)
  3. `backlog.notification`(V29 が合格のときだけ)
  4. `backlog.activity` の `scope=space`(最後。参加していないプロジェクトの内容が届かないかは未検証。V28)
- すぐ止める条件は、runbook の「Events とスキルの有効化: 順番とすぐ止める条件」。1 つでも当たったら先へ進まない
- 試せなかった項目は「合格」ではなく「未検証」と記録する
- 運用者が、`https://<domain>/mcp?events=true` などで接続する(運用者専用の Portal 登録か、直接接続)
  - 直接接続で成功しても、Portal 経由の成功の代わりにはならない
  - 注意: URL の opt-in はアクセス制御ではない。この期間に `events=true` を知っている人が使うのは防げない
- Events の確認リスト
  - [ ] `events/list` に `backlog.activity` が出る(Portal 経由では `<server id>_backlog.activity` の形)
  - [ ] `project_keys` を指定して購読でき、Backlog で課題を更新すると 30 秒程度で届く
  - [ ] 届くのは最小の項目だけ(件名・コメント・名前が無い)
  - [ ] 接続を切って再接続すると、cursor から再開する(取りこぼし・重複が無い。重複は eventId で消える)
  - [ ] stream が上限時間・トークンの期限で閉じ、再接続で続く
  - [ ] Backlog のトークンが切れたとき(401)、再接続で回復する(無限に再接続し続けない)
  - [ ] Portal が arguments(`project_keys` など)をそのまま渡す
  - [ ] Gateway の DLP が Events の経路でも動く。`dlp_blocked` のあとに再試行のループにならない
  - [ ] 同じ利用者が複数の stream を開いたとき、Backlog のレート制限(429)で他のツールが止まらない
  - [ ] Workers Logs に診断ログ(開始・終了理由・check の回数・状態コード)が出て、値や本文は出ていない
  - [ ] Portal 経由で `events=true` が保持される(P3 の本判定。認可後・再接続後・Portal の設定更新後も)
  - [ ] `backlog.notification` を購読でき、新しい通知だけが届く。購読しても通知が既読にならない(V29)
  - [ ] Portal 経由の `events/stream` で、`Mcp-Name` の不一致(400 / -32020)が出ない(V31)
  - [ ] Portal が `subscriptions/listen` を呼んでも、待ち続けずに接続が続く(V32)
  - [ ] `scope=space`(最後): 参加していないプロジェクト・見られない課題のイベントが届かない(V28 の手順 (3))。`invalid_project` が毎回出ない(同 (4))
  - [ ] クライアントが切断したあと、診断ログの `events_check` が増え続けない(実機のランタイムが切断を伝えるかは未確認。伝わらなくても 15 分で止まる)
  - [ ] 購読中に、プロジェクトの参加を外す・権限を下げると、配信が止まる
  - [ ] 15 分を超えて使い、stream の再接続と、MCP・Backlog のトークンの更新をまたいで続く
  - [ ] 1 つずつ通ったあと、最終の構成(`?events=true&skills=true` と、使うなら `toolsets` / `read_only`)でも同じに動く
  - [ ] 止める手順(下の「止め方」)を 1 回試し、止まるまでの時間を測る

## 7. 全員に有効化する
- 手順 6 がすべて通ったあと、運用者の承認を別に取ってから行う(マージやデプロイの承認とは別)
- 全員向けの Portal 登録の URL に `events=true` を付ける(cloudflare-infra の Terraform。leader から依頼する)
- 注意: これは「その登録を使う全員の一括の有効化」であり、利用者ごとの選択ではない
- `hostname` を変えるとリソースの置き換えや管理者の再認証が要るかは未確認(`prevent_destroy = true`)。cloudflare-infra 側で plan を見てから適用する

## 止め方(どの段でも)
どうなったら止めるかは、runbook の「Events とスキルの有効化: 順番とすぐ止める条件」の表。リリース全体を戻すときは、次の順にする。
1. **自動デプロイを止める**: `gh workflow disable Deploy -R <下流>`
2. **ロールバック**: `wrangler rollback <手順 0 で控えた version ID> --name <Worker 名>`(Cloudflare のダッシュボードの Deployments からでもよい)
3. **main を戻す**: 下流の main で、取り込んだ変更を `git revert` して push する(Deploy は止めてあるので、デプロイは走らない)
4. **Deploy を再開**: `gh workflow enable Deploy -R <下流>`。必要なら workflow_dispatch で、戻した版を改めてデプロイする
- Events だけを止めたいときの補助: Portal の URL から `events=true` を外す(既に開いている stream と、直接接続には効かない)
- **最悪の停止時間 = ロールバックの反映 + 15 分**(2026-12-21、cto 決裁 第 4 報の追補 1)
  - stream の最大寿命は 15 分(MCP トークンの期限・Backlog トークンの期限のほうが早ければ、そこで閉じる)
  - ロールバックが既存の長い接続を切るかは未確認なので、切れない前提で見積もる
  - 特定の利用者の stream をすぐに止めるには、grant の削除に加えて Backlog 側の連携解除が要る(runbook 5-4)
  - その間に追加で配られうるのは、最小の項目(種類・プロジェクト・日時・参照)だけ
- 配ったデータは、止めても取り消せない

## 人の判断・承認が要るところ
- 手順 0〜7 の実行(運用者)
- 手順 3 のアカウントの用意(非参加・閲覧制限・ゲスト)
- 手順 7 の全員への有効化(cloudflare-infra の変更を含む)
- 受け入れる危険(ADR 0022 の「受け入れた危険」): 未検証の前提のまま main に入ること、最悪の停止時間(ロールバックの反映 + 15 分)、同時に開ける stream の数を制限しないこと、URL の opt-in はアクセス制御ではないこと
