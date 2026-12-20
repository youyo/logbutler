# ADR 0021: `/mcp` のハンドラを `@modelcontextprotocol/server` 自身の `createMcpHandler` に移す(振る舞いは変えない)

- 状態: 採用(2026-12-20。cto の決裁(条件付き承認)の段 1)
- 関連: ADR 0002(ステートレスな `createMcpHandler`。**本 ADR でハンドラの出どころを変更**)、ADR 0008(2026-07-28 と旧版の両レーン)、ADR 0018(MCP の POST 本文の上限 8 MiB)、ADR 0022(Events。本 ADR はその段 1)、`plans/events-rollout.md`、`src/mcp/http-handler.ts`、`test/e2e/mcp-http-surface.test.ts`

## 背景

Logbutler を MCP の Events(SEP-3415。イベントの種類の発見と、購読による配信)に対応させ、Cloudflare MCP Server Portals 経由でポーリングなしに更新を届けたい(Events の設計は ADR 0022)。Events は `@modelcontextprotocol/server` 2.6.x の `ext/events` が実装している。

今の `/mcp` は `agents`(0.28.1)の `createMcpHandler`(`agents/mcp/server`)で動いている。agents は次の理由で 2.6.x への更新の妨げになる。

- `@modelcontextprotocol/server` を peer 依存として 2.3.1 に固定している。
- 自分のハンドラで SDK を包み、SDK のオプションの一部(`bus` など)を受け付けない。

cto の決裁(2026-12-20)は、本番の変更を 3 段に分けた。

- **段 1(本 ADR)**: 固定済みの server 2.3.1 のまま、ハンドラを SDK 自身の `createMcpHandler` へ一括で移す。振る舞いは変えない。
- **段 2(別の PR)**: server 2.6.x への更新と、agents の除去。
- **段 3(別の PR)**: Events の実装(ADR 0022)。

`events/*` だけを別のハンドラへ振り分ける案と、peer 依存の `overrides` は決裁で却下された。

## 決定

- `/mcp` の HTTP ハンドラを `src/mcp/http-handler.ts` の `createMcpHandler(factory, { route })` にする。MCP の処理は `@modelcontextprotocol/server` 2.3.1 の `createMcpHandler(factory)` に任せる。`legacy` は既定の `'stateless'` で、2026-07-28 レーンと旧版レーンの両方を同じ factory で受ける。
- SDK のハンドラは Origin / Host の検証も CORS もしない(JSDoc に "deliberately validation-free" とある)。そこで、agents のハンドラが SDK の外側でしていた処理を、**同じ順序・同じ値で** `http-handler.ts` に再現する。
  1. パスが `/mcp` と違えば 404 `Not Found`。OAuthProvider は `/mcp/...` も apiHandler に渡すため。
  2. localhost 系か `*.workers.dev` のときだけ Host ヘッダーを検証する(403)。
  3. Origin は localhost 系と、workers.dev の自ホストだけを許す(403)。
  4. OPTIONS は 200 を返す。
  5. 例外は 500 の JSON-RPC Internal server error を返す。応答は移行前のままにし、加えて診断ログ `{"event":"mcp_handler_error","error_name":...}` を 1 行出す。`error_name` は Error なら name、それ以外は typeof。message・stack・本文・URL のクエリなどの値は出さない。SDK は factory の例外を自分で 500 にするので、factory を包んで記録する。これはデプロイ直後の確認で Workers Logs から見るイベント名(runbook)。
  6. 応答に固定の CORS ヘッダー(`MCP_CORS_HEADERS`。agents の既定と同じ値)を付ける。

  検証には SDK が export する `hostHeaderValidationResponse` / `originValidationResponse` / `localhostAllowed*` を使う。
- `src/mcp/request-body.ts`(8 MiB の上限と 413、`parsedBody` での受け渡し)はそのまま残す。変えたのは型の import と冒頭のコメントだけ。SDK に `maxRequestBodySize` は渡さない。壊れた JSON が 4〜8 MiB のときの挙動が変わるのを避けるため。
- **`authInfo` は渡さない**。移行前も渡っていなかった。agents は `ctx` の verified OAuth context(`Symbol.for("cloudflare.workers-oauth-provider.verified-context.v1")`)から `authInfo` を作るが、workers-oauth-provider 1.2.3 はこの symbol を設定しない。さらに apiHandler は `ctx` をハンドラに渡していない。SDK の `fetch(request, { authInfo, parsedBody })` で渡せることは確認したので、段 2 以降で要るときに足す。
- apiHandler の後処理は変えない。対象は次のもの。
  - Backlog 401 を HTTP 401 + `WWW-Authenticate` に変換すること
  - stale の印
  - 診断ログ
  - toolsets クエリの 400
  - `UPLOAD_BUCKET` によるツールの出し分け
- `agents` は package.json に残す。src と test からの import はなくなった。除去は段 2 で、依存の更新と同じ PR で行う。CLAUDE.md の「API の確認」も `node_modules/agents/docs/` を指しているので、そのときに一緒に直す。

## 移行の前後比較

比較の手順は 3 つ。

1. 先に `test/e2e/mcp-http-surface.test.ts`(Worker 全体への HTTP、14 件)と `test/unit/mcp-handler.test.ts`(ハンドラ単体、5 件)を書き、移行前の main で通ることを確かめてコミットした(このブランチの最初のコミット)。期待値は移行前の実測値そのもの。
2. 移行後、**テストを変えずに**同じテストが通る。unit の変更は、ハンドラの import 先だけ。
3. 加えて、使い捨てのスクリプトで 23 種類の要求を Worker 全体に送り、移行の前後で記録を比べた。記録したのは、status、`Access-Control-*`・`Allow`・`Vary`・`Content-Type`・`WWW-Authenticate` のヘッダー、本文の先頭 160 文字。JSON の diff は**差分なし**だった。

「固定の CORS」は次の 5 つのヘッダーを指す。

- `Access-Control-Allow-Origin: *`
- `Access-Control-Allow-Methods: GET, POST, DELETE, OPTIONS`
- `Access-Control-Allow-Headers: Content-Type, Accept, Authorization, mcp-session-id, MCP-Protocol-Version, Mcp-Method, Mcp-Name`
- `Access-Control-Expose-Headers: mcp-session-id`
- `Access-Control-Max-Age: 86400`

「OAuthProvider の CORS」は、Origin がある要求にだけ付く。Origin を反射し、`Allow-Methods: *`・`Allow-Headers: Authorization, *`・`Expose-Headers: WWW-Authenticate, Retry-After`・`Vary: Origin` を付ける。すでにあるヘッダーは上書きしない。

| 要求 | 移行前(agents) | 移行後(SDK + http-handler) |
|---|---|---|
| OPTIONS `/mcp`(Origin なし。認証の有無を問わない) | 204、CORS なし(OAuthProvider が答える) | 同じ |
| OPTIONS `/mcp`(Origin あり。認証の有無を問わない) | 204、OAuthProvider の CORS | 同じ |
| 未認証の GET / POST | 401 + `WWW-Authenticate: Bearer realm="OAuth", resource_metadata=...` | 同じ |
| 認証済みの GET / DELETE / PUT | 405 `Method not allowed.`(-32000)、固定の CORS | 同じ |
| 認証済みの POST(旧版 `initialize`) | 200 SSE、固定の CORS | 同じ |
| 認証済みの POST(2026-07-28 `tools/list`) | 200 JSON、固定の CORS | 同じ |
| 認証済みの POST(壊れた JSON) | 400 Parse error(-32700)、固定の CORS | 同じ |
| Origin `http://localhost:*` つき POST(両レーン) | 200、固定の CORS + `Vary: Origin` + Expose に `WWW-Authenticate, Retry-After` を追記 | 同じ |
| Origin が localhost 以外の要求(`https://client.example`・自オリジン `https://logbutler.test`。POST 両レーン / GET / DELETE) | 403 `Invalid Origin: <host>`(-32000)、固定の CORS + OAuthProvider の追記 | 同じ |
| 認証済みの `/mcp/x`(POST / GET) | 404 `Not Found`、固定の CORS | 同じ |
| `?toolsets=bogus` | 400 `invalid_query`、CORS なし(ハンドラの外で作る応答) | 同じ |
| Backlog が 401 を返す `tools/call` | 401 `invalid_token` + `WWW-Authenticate`。CORS は Origin があるときの OAuthProvider の分だけ | 同じ |
| factory の例外(unit。旧版 / 2026) | 500 JSON-RPC -32603 `Internal server error`、固定の CORS | 同じ |
| workers.dev のホストで Host が違う(unit) | 403 `Invalid Host: <host>`、固定の CORS | 同じ |
| ハンドラ自身の OPTIONS(unit。Worker 全体では OAuthProvider が先に答えるので届かない) | 200、固定の CORS | 同じ |

### テストで観測できない内部の差

旧版レーンの処理が、agents 独自の互換ハンドラから SDK の `legacy: 'stateless'`(`createLegacyStatelessFallback`)に替わる。差は次の 3 つ。

- **サーバーからクライアントへの要求**(elicitation / sampling / roots): agents は即座に -32603 のエラーにしていた。SDK は SSE に送ってしまい、ステートレスなので返事が来ない。src にはこれらの呼び出しがない(`elicit` / `createMessage` / `sendRequest` / `listRoots` を grep して確認)ので、実害はない。使い始めるなら、2026-07-28 レーンの `inputRequired(...)` を使う。
- **処理前に中断された要求**: agents は 499 を返していた。SDK は処理に進み、中断の時点で後始末する。クライアントは応答を受け取らないので、観測できる差はない。
- **AsyncLocalStorage による auth context**(`getMcpAuthContext`)はなくなる。src では使っていない。

## 理由

- 段 2(server 2.6.x への更新)の差分を、依存の版と Events 関連の変更だけにするため。ハンドラの出どころの変更は振る舞いを変えずに先に入れ、前後比較で固定しておく。
- Origin の検証と CORS を agents と同じに保つのは、本 ADR の目的が「振る舞いを変えない」だから。
  - 今の Origin の検証は、bearer token のリモート MCP には厳しすぎる可能性がある。自オリジンでも 403 になる。
  - ただし緩めるのは別の判断なので、本 ADR では変えない(再審議条件)。

## 却下した案

- **SDK のハンドラだけで済ませる(Origin の検証・CORS・route の検査をしない)**: ブラウザの Origin つきの要求が 403 から 200 に変わり、CORS ヘッダーも変わる。「振る舞いを変えない」に反する。
- **`events/*` だけを別のハンドラに振る / peer 依存の `overrides`**: cto の決裁で却下。
- **SDK に `maxRequestBodySize: 8 MiB` を渡して `request-body.ts` をやめる**: 413 の本文(`{"error":"payload_too_large"}`)と、壊れた JSON が 4〜8 MiB のときの挙動が変わる。

## 帰結

- `/mcp` の全ツールの経路が変わる。デプロイの直後に確認とロールバックの手順を使う(`docs/runbook.md` の「全ツールの経路が変わるデプロイの直後の確認とロールバック」)。
- `agents` は package.json に残るが、使われていない。段 2 で外す。
- SDK のハンドラは `subscriptions/listen`(変更イベントの購読)を持つ。これは移行前も同じで、agents は 2026-07-28 レーンを SDK にそのまま渡していた。Events の購読(段 3)は、この上に載せる。

### 追記(2026-12-21): 上の「Events の購読(段 3)は、この上に載せる」は誤り

- 独立レビュー(Carbon)の指摘で確認した。server 2.6.0 の `ext/events` の `events/stream` は、`subscriptions/listen`(`listenRouter`)の上には載らない別の機構である。`subscriptions/listen` は `dist/index.mjs:1243-1247` で `listenRouter.serve` が受ける。`events/stream` は `dist/ext/events/index.mjs:3364` が `#push.open` で扱い、`:3372` の `markStreamingMethod` で印を付け、`dist/index.mjs:1292-1297` の `isStreamingMethod` がストリーミングのメソッドとして扱う(keep-alive なし)。
- `subscriptions/listen` は、ADR 0002 の 2026-12-21 の追記で、`tools.listChanged: false` を広告して即座に終わらせた。段 3 の設計では、`events/stream` の読み取り(apiHandler の `await response.text()`)の扱いを、`subscriptions/listen` と切り離して決める。
- 本文は書き換えない(判断時点の記録として残す)。

## 適用範囲

- `/mcp` の HTTP 入口(`src/mcp/api-handler.ts` → `src/mcp/http-handler.ts`)と、テストのヘルパー(`test/helpers/mcp.ts`)。

## 再審議条件

- Origin の検証で、ブラウザから直接つなぐクライアントや Portal が 403 になると分かったとき。緩めるなら別の ADR にし、`mcp-http-surface.test.ts` の期待値を意図して変える。
- server 2.6.x(段 2)で、SDK が Origin / Host の検証や CORS を自分で持つようになったとき。二重にならないよう整理する。

## 未検証の前提

1. 本番のクライアント(Portal、Claude など)は、Origin を付けないか localhost の Origin で `/mcp` を呼ぶ。今の 403 の挙動で問題が出ていない以上、前後で同じなら影響はない。デプロイ直後の確認(runbook)で、ツール一覧の取得と呼び出しが通ることを見る。

## 追記(2026-12-21): 段 2 の結果

- `agents`・`@modelcontextprotocol/client`・`@modelcontextprotocol/sdk` を依存から外した。src・test・scripts からの import は無い(grep で確認)。client と sdk は agents の peer 依存を満たすためだけに入れていた(ADR 0003)。lockfile は 150 パッケージの削除だけで、追加・更新はない。外した時点で `mise run test` / `mise run lint` / `mise run deploy:check` が通り、バンドルの大きさも変わらない(2006.92 KiB / gzip 392.24 KiB)。
- そのうえで server を 2.6.0 に上げた(2 週間ルールの例外。ADR 0022 の 2026-12-21 の追記)。上の「移行の前後比較」の表のうち、変わったのは「認証済みの GET / DELETE / PUT」の 405 に `Allow: POST` が付くことだけ(server 2.4.0 の CHANGELOG、PR #3002)。
- 2.6.0 の `createMcpHandler` も Origin / Host の検証と CORS を持たない。`http-handler.ts` の再現はそのまま要る。
- 帰結の「`agents` は package.json に残る」は解消した。CLAUDE.md・AGENTS.md の「API の確認」から `node_modules/agents/docs/` を外した。
- `pnpm-workspace.yaml` の `allowBuilds` にある `core-js-pure: false` は agents の依存ツリー(`@babel/runtime-corejs3`)由来で、今は入らない。設定の変更は段 2 の範囲外なので残した。
