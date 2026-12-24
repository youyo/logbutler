# ADR 0023: Logbutler の MCP ツールを使うためのスキルを、MCP の Skills extension で配る(2026-12-24 から既定で有効)

- 状態: 採用(2026-12-21。利用者の決定と、cto の決裁 第 4 報(迷っている点 4)と第 4 報の追補 2(1)が済んでいる。マージ前の独立レビュー(verifier・Sol・Carbon)の採否は下の表のとおり)
- 関連: ADR 0002(ステートレス。capabilities の見張り)、ADR 0007(応答サイズの上限。スキルは対象外)、ADR 0008(フラグを環境変数にしない・URL クエリ)、ADR 0018(R2 の binding で prepare の有無が変わる)、ADR 0019(固定の文書の型)、ADR 0021(SDK の createMcpHandler)、ADR 0022(Events。opt-in の判定を同じ 1 か所に置く)

## 背景

利用者は、Logbutler のツールを上手に使うためのスキル(どのツールをどの順で使うか、よくある作業の手順、引数の勘所)を、MCP の上で配りたい。logvalet のスキル(CLI の `lv` を使う)をそのまま配るのではなく、Logbutler の MCP ツールに合わせて新しく書く。logvalet のスキルは中身の参考にだけ使う。

- MCP には Skills extension(SEP-2640、`io.modelcontextprotocol/skills`、Final)がある。`skills/list`・`skills/get`・`resources/read` で `skill://<name>/SKILL.md` を配る
- `@modelcontextprotocol/server` 2.6.0(段 2 で導入済み。ADR 0022 の追記)に `ext/skills`(`SkillsExtension`・`skillEntry`・`memorySkillFiles` など。experimental)がある
- Cloudflare MCP Server Portals は Skills over MCP を中継する(URI にサーバー ID を前置きする)。Claude Code と claude.ai のコネクタが受け取る(いずれも公式ドキュメントの記述。実機では未確認。V33)

## 利用者の決定(2026-12-21、leader 経由)

- まず 4 本で始める: `guide`・`my-work`・`issue-investigate`・`issue-create`
- 日本語で書く
- 書き込み系も配る
- **書き込み前の承認の文言は入れない**。確認は MCP のツールの注釈とクライアントの側に任せる(重複させないため)

## 決定

### 仕組み
- SDK の `SkillsExtension` を `new McpServer(info, { extensions: [...] })` で載せる。要求ごとに McpServer を作るので(ADR 0002)、要求ごとに extension も作る
- **opt-in**: `/mcp?skills=true` のときだけ配る(cto の決裁 第 4 報)。クエリの解釈は `src/mcp/opt-in.ts` の `parseOptIn` の 1 か所に置く(P3 が落ちたときの作り直しを小さくするため。Events の `events` も同じ関数に足す)
  - 値は `true` / `false` / 空(= 無効)。大文字と前後の空白は許す(`read_only` と同じ)
  - 不正値・重複・綴りの表記ゆれ(小文字にして `_` `-` 空白を除くと `skill` か `skills` に一致する、`skills` 以外のキー。`SKILLS` `skill` `skill_s` など。cto の決裁 第 5 報で、`skil` を含む広い判定から、決めた綴りとの一致だけに狭めた)は QueryError で 400 `invalid_query`。`enable_skills` `skillset` `skills[]` などの無関係のキーは無視する
  - 綴り違いの 400 は、すでに `skill` `SKILLS` `skill_s` などを URL に付けている接続にとって意図した非互換(黙って無効のまま接続するより、気づけるほうを採る)。無関係のキー(`skills[]` など)は無視され、有効にもならない。unit で固定している
  - クエリが無ければ、capability も resources も出さない。既存の E2E と `test/snapshots/tools_list.json` は無変更で通る
- **resources の capability で listChanged / subscribe を true にしない**。スキルが resources のテンプレートを登録すると McpServer は `resources.listChanged: true` を既定で広告するので、`skills=true` のときだけ `capabilities.resources = { listChanged: false }` を先に入れる(`src/mcp/server.ts`)。subscribe は広告しない
  - PR #15 の capabilities の見張りの unit に、`skills=true` の構成の 1 ケースを足した。修正前は `listChanged: true` で落ちることを確かめた
  - E2E で、`skills=true` でも `subscriptions/listen`(resources の変更・購読を含む全種類の filter)が 5 秒以内に返ることを確かめる。修正を外すと 5 秒で落ちることを確かめた
- **SDK の `SkillCatalog`(`SkillsExtension.load`)は使わない**(仕様の「SkillCatalog」からの逸脱。意図は満たす)。その source は必ず `readDirectory` と `listResources` を持ち、`directoryRead` の広告と resources/list への掲載が付いてくる。代わりに `list` / `get` / `read` だけの `SkillSource` を作り(`src/skills/extension.ts`)、entry(digest・size)は SDK の `skillEntry` で作る
  - `strict: true`(不正な entry はエラー)
  - `cacheHint` は `ttlMs: 3600000`(1 時間。本文はデプロイでしか変わらない)、`cacheScope: "private"`(出し分けが接続 URL で決まるため、共有のキャッシュには載せない)
  - `onWarning` は値を出さない構造化ログ(`{"event":"skills_warning"}`。path が既知のスキル名のときだけ `skill` を添える。path にはクライアントが送った URI が入りうるので、path と message は出さない)
  - `skills/list` はページを分けない(cursor を渡されたら -32602)
- Workers にファイルシステムは無いので、本文は TS のモジュールの固定の文字列にする(`src/skills/docs/*.ts`)。`.md` の import は wrangler の top-level の `rules` が要り、下流に届く設定を変えるので採らない

### 出し分け
- 各スキルは必須のツール(`requiredTools`)と任意のツール(`optionalTools`)を宣言する
- 判定には、ALL_TOOLS ではなく、その要求で実際に公開されるツールの名前を使う(`selectTools(tools, toolConfig)`。`tools` は UPLOAD_BUCKET が無ければ prepare を除いた一覧。ADR 0018)
- 必須が 1 つでも欠けたら、そのスキルは skills/list に出さず、`skills/get`・`resources/read` でも返さない(URI を知っていても読めない)
- 任意のツールが欠けたら、**本文の末尾に「この接続で使えないツール」の節を足し、欠けたツールを並べる**(本文から外す案は採らない。文書を部分ごとに組み立てる仕組みが要り、どの文が消えたかを unit で固定しにくいため)。digest は配る本文そのものから計算する
- 4 本の必須(`src/skills/docs/*.ts`):

| スキル | 必須 | 任意(主なもの) | 書き込み |
|---|---|---|---|
| guide | なし(入口) | project_list・user_me・search・project_conventions・issue_list・issue_get・watching_list・meta_* ・feedback | なし |
| my-work | my_tasks | issue_list・watching_list・notification_count・notification_list・issue_get | なし |
| issue-investigate | issue_get | issue_context・issue_comment_list・issue_timeline・issue_related_list・issue_list・issue_attachment_list・issue_attachment_download・search・project_conventions | なし |
| issue-create | issue_create・meta_issue_types | project_list・project_conventions・project_users・project_get・meta_categories・meta_version・issue_list・issue_get・issue_attachment_prepare・issue_attachment_upload | issue_create・issue_attachment_prepare・issue_attachment_upload |

- `read_only=true` では issue-create が消える。`toolsets=issue` では my-work(my_tasks は analysis)と issue-create(meta_issue_types は meta)が消える。UPLOAD_BUCKET が無い Worker では issue-create の末尾に prepare が並ぶ

### 本文(`src/skills/`)
- env・ToolContext・backlog を import しない固定の文書(ADR 0019 と同じ型)。E2E で、構成の違う 2 つの Worker(公開 URL・Backlog のスペース・利用者・トークン・UPLOAD_BUCKET の有無が違う)の応答が、公開ツールの差(末尾の節)を除いて一致し、どちらの環境の値も出ないことを確かめる
- 書く内容: どのツールをどの順で使うか、よくある作業の手順、引数の勘所(`detail=summary`・`max_response_tokens` と `response_too_large`・`timezone`・`status_id=not-closed`・`me`・ID を決め打ちしない・`engagement`)
- unit で固定すること(`test/unit/skills.test.ts`)
  - 本文に出るツール名が ALL_TOOLS に実在し、必須 ∪ 任意 と一致する(出し分けから漏れるツールを本文に書かない)
  - frontmatter(name・description)が SDK の規則どおりで、そのまま読める
  - スキルが挙げる書き込みツールの一覧(上の表)と、それらがすべて `readOnlyHint: false` の注釈を持つこと
  - 初期の 4 本は、Destructive のツール(`destructiveHint: true`)を必須にも任意にも本文にも挙げない
  - 承認の文言(「承認」)を入れない。書き込みツールを挙げるスキルにだけ、次の 1 文を 1 回入れる: 「書き込みの前の確認は、ツールの注釈と MCP クライアントの確認の仕組みに任せる(このスキルでは別の確認を求めない)。」(`src/skills/note.ts`)
  - ツール側の安全策を迂回させる文言を書かない(`confirm_issue_key`・確認の省略・自動承認・冪等キーなど)
  - logvalet の CLI の呼び出しを残さない
- 重複の確認など、作業の手順としての確認は書いてよい(issue-create の手順 5)

## 受け入れた危険(利用者の決定による)

- **クライアントが自動承認の設定だと、書き込みが確認なしに実行される**。スキルには承認の文言が無く、確認はツールの注釈(`readOnlyHint: false` など)とクライアントの確認の仕組みに任せるため。初期の 4 本で書き込みを伴うのは issue-create だけで、Destructive のツールは挙げない(cto の条件)
- スキルの本文はクライアントにとって信頼できない入力として扱われる(SEP-2640)。本文は全員に同じ静的なテキストで、利用者ごとの内容は含めない

## cto の決裁の要点

- 第 4 報(迷っている点 4): Skills extension で配ることと、toolset / read_only への連動を承認。初期は opt-in。出し分けは実際の一覧で、必須と任意を分ける。本文は feedback と同じ型。P3 が落ちたら再上申
- 第 4 報の追補 2(1): 承認の文言を入れないことを承認。代わりに、挙げる書き込みツールの注釈を unit で固定し、初期の 4 本は Destructive のツールを挙げない。Destructive のツールを使うスキルを足すときは再上申
- P3 の確認はマージ前のゲートにする(cto は異論なし)。**2026-12-23 に有効化の前のゲートへ変更した(下の追記)**。opt-in の判定は 1 か所に閉じ込める(`src/mcp/opt-in.ts`)

## 未検証の前提

確認手順は [docs/manual-verification.md](../manual-verification.md) の V33・V34 と P3。

1. **P3(Portal 経由の opt-in は未検証)**: Portal が登録 URL のクエリ(`?skills=true`)を保持する。落ちるなら opt-in の方式ごと再上申(`src/mcp/opt-in.ts` だけを作り直す)
2. **V33**: Portal 経由で、スキルが `skill://<サーバー ID>/<name>/SKILL.md` として見え、Claude Code の `/mcp` の「View skills」と `/logbutler:<name>` で使える
3. **V34**: `toolsets` / `read_only` を付けた接続で、出し分けた結果が Portal 経由でも同じに見える(Portal がスキルを接続ごとに取り直すか、キャッシュの `ttlMs` を守るか)
4. クライアント側の条件(公式ドキュメントの記述で、実機では未確認): Claude Code v2.1.331 以降(claude.ai のコネクタ経由は v2.1.347 以降)。`claude -p`・Agent SDK・GitHub Actions では使えない。Team / Enterprise は組織が「Skills over MCP」を有効にするまで無効(2027-01-21 から既定で有効)

## 適用範囲

- 効く: 初期の 4 本の配り方・opt-in・出し分け・本文の条件
- 効かない: 5 本目以降の文面(本数と言語は利用者が決める)、Destructive のツールを使うスキル(再上申)、クライアント側の確認の設定

## 再審議条件

- P3 でクエリが落ちると分かった(Events と共通)
- Destructive のツールを使うスキルを足したい
- クライアントが書き込みの確認を出さない既定だと分かった
- 利用者がスキルを既定で有効にしたい
- `ext/skills` の API が次の版で変わった(experimental)、または SkillCatalog が readDirectory / listResources を外せるようになった

## 独立レビュー(決裁とは別の記録)

verifier・Sol・Carbon の指摘と採否。

| # | レビュー | 指摘 | 採否 | 反映 |
|---|---|---|---|---|
| 1 | verifier | PASS。軽微 2 件: 未実測の断定(my-work の「どちらも読むだけで、既読にはならない」)、綴り違いの非互換 | 採る | 断定をやめ「読み取り専用のツール(Logbutler は既読にする API を呼ばない)」に弱めた。綴り違いの 400 を README と本 ADR に明記した |
| 2 | Sol(openai/gpt-6.1-sol、2026-12-21) | 条件付き。(a) 失敗した Promise の消し方: 上限での全消し → 同じキーの再登録 → 古い Promise の失敗で、新しいエントリーを消す競合 | 採る | `cachedEntry` に分け、いまのエントリーが自分のときだけ消す。競合を再現する unit を先に書き、修正前に落ちることを確かめた |
| 3 | Sol | (b) 綴り違いの 400 は既存 URL への非互換なので明記する | 採る | README のスキルの節と本 ADR に書き、`SKILLS` が有効化しない(400)ことと、無関係のキーが無視されることを unit で固定した(第 5 報で判定を狭めた) |
| 4 | Sol | (c) Portal での URI の往復と、接続間で本文が混ざらないことを実機で確かめる | 採る | docs/manual-verification.md の V33 に「skills/list の URI をそのまま resources/read(skills/get)に渡して読める」、V34 に「toolsets が違う 2 接続で同じスキルの本文が混ざらない」を足した |
| 5 | Sol | 採らなかった指摘 | なし | SSE の終了は既存の E2E(`skills=true` の `subscriptions/listen`)で固定済み |
| 6 | Carbon(agy の gemini-4-carbon-high) | 条件付き。(a) 指摘 4: PR #17 と実機確認の番号(`## I.`・V28・V29)がぶつかる | 採る | #16 の側を `## J.` と V33・V34 に改番し、ADR と README の参照も直した |
| 7 | Carbon | (b) 指摘 6: `skills/get` が生の URI で引き、`resources/read` と URI の扱いが違う。本文に絶対の `skill://` リンクがあると Portal の前置きで壊れる | 採る | source の `get` と `read` は `new URL(uri).href` で正規化してから引く。`skill://GUIDE/SKILL.md` で get と read が同じ結果になることと、本文に絶対の `skill://` が無いことを unit で固定した |
| 8 | Carbon | opt-in のテストファイルの統合 | #17 の rebase で行う | #16 では行わない |
| 9 | verifier(2026-12-23、e24ff3f) | PASS。軽微 2 件: `toolsets=analysis` では issue-investigate が配られないのに、my-work が無条件にそこへ移ると案内する。本 ADR の古い記述 | 採る | my-work の案内を「配られていれば」に直し、本 ADR の状態の行と 6 の記述を直した |

## 追記(2026-12-23): P3 を測らずにマージする

- **経緯**: P3 はマージの前に Portal で測る予定だったが、測定に使える環境が用意できなかった
- **利用者の承認**: P3 が外れると「Portal 経由では使えない機能が main に残る」ことを示したうえで、公式文書を根拠に #16・#17・#18 をマージし、下流の環境で確かめる案を選んだ。本番へのリリースと有効化の承認は、これとは別に取る
- **cto の決裁 第 6 報(C)**: 利用者がこの危険を受け入れること、クエリ付きの `resource` の E2E を入れること、「Portal 経由の opt-in は未検証」と明記することを条件に認めた
- **P3 の位置づけ**: マージの条件から外し、Portal 経由で `skills=true` を有効にする前の必須の確認にする。落ちたら代替を作らずに再上申する。直接の接続では使えるので、自動では revert しない
- **根拠と限界**: Cloudflare の文書(https://developers.cloudflare.com/cloudflare-one/access-controls/ai-controls/mcp-portals/ )は、元の URL に接続すると書いているが、クエリを保つとは明記していない。認可の側は、`/authorize` と `/token` の `resource` がクエリ付きの URL でも通ることを E2E で固定した(`test/e2e/client-control.test.ts`)。実際の Portal が何を送るかは未確認

## 追記(2026-12-24): 既定で有効にする

再審議条件の「利用者がスキルを既定で有効にしたい」に当たり、cto の決裁 第 7 報(条件付き承認)を受けた。経緯・上書きした決裁・止める手段は、ADR 0022 の同じ日の追記にまとめた。スキルに固有の点だけを書く。

- 省略・空・`skills=true` は有効、`skills=false` だけが無効。上の「opt-in」「空(= 無効)」「クエリが無ければ、capability も resources も出さない」は、`skills=false` のときの説明に変わる
- guide には必須のツールが無いので、`skills=false` を付けない限り、どの接続でも 1 本以上を配る
- **利用者が受け入れ直した危険**: 課題を作るスキルが全員に見える。書き込みを自動承認するクライアントでは、確認なしに書き込まれうる(記録は ADR 0022 の追記)
- `resources` の広告が既定の接続に出る。旧版のクライアントは `resources/list` を呼びうるので、旧版の initialize でも一覧とツールの呼び出しが動くことを E2E で固定した
