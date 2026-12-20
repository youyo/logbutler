# ADR 0002: 認可サーバーと MCP サーバーを 1 つの Worker に同居させる

- 状態: 採用(M01)
- 日付: 2026-10-28

## 背景

`@cloudflare/workers-oauth-provider` v1(採用: 1.2.3)は 2 つの構成を提供する。

- **分離**: `OAuthAuthorizationServer`(認可サーバー)と `OAuthResourceServer`(MCP エンドポイント)を別の Worker に置き、Service Binding の `validateToken` でつなぐ。ライブラリの README が推奨する形。
- **同居**: `OAuthProvider` 1 つで、認可サーバーと唯一のリソースサーバーを兼ねる。`apiRoute` 配下が `apiHandler`(MCP)に、それ以外が `defaultHandler`(`/authorize` など)に届く。README は「完全にサポートされる」としている。

(`OAuthAuthorizationServer` + `OAuthResourceServer` を 1 つの Worker に置く第三の構成も可能。)

## 決定

`OAuthProvider` による同居構成にする(`src/auth/authorization-server.ts`)。

- `apiRoute: "/mcp"` → `apiHandler`(ステートレスな `createMcpHandler`。リクエストごとに `McpServer` を生成)
- `defaultHandler` → Hono アプリ(`/authorize`・`/callback`・`/healthz`)
- `/token`・`/register`・`/.well-known/oauth-authorization-server`・`/.well-known/oauth-protected-resource/mcp` は `OAuthProvider` が処理

理由:

1. Logbutler の MCP リソースは 1 つ(`/mcp`)で、認可サーバーも 1 つ。リソースを複数に増やす予定がなく、分離のメリット(リソースごとの独立デプロイ・独立スケール)がない。
2. 分離すると Worker が 2 つ、Service Binding が 1 つ、デプロイ単位と Cloudflare Access のアプリ定義が増える。個人・小規模チーム用途の運用コストに見合わない。
3. トークンの検証は KV 参照とその場の復号で完結し、RPC のホップが要らない(分離だと `/mcp` のたびに Service Binding 越しの RPC が 1 回増える)。
4. Backlog のトークンを含む `props` を復号できるのが認可サーバーだけであるという制約が、同居なら自然に満たされる(`apiHandler` は `ctx.props` を直接受け取る)。
5. ルーティングは「`/mcp` か、それ以外か」だけで、Hono は `defaultHandler` 内に閉じる。`createMcpHandler` の戻り値を直接 default export せず、`{ fetch }` で `OAuthProvider` を呼ぶ(issuer・resource を `PUBLIC_BASE_URL` から作るため、`OAuthProvider` は最初のリクエストで生成して isolate 内で使い回す)。

## 帰結

- issuer とリソース識別子(`<PUBLIC_BASE_URL>/mcp`)は固定の正規 URL が必要なので、環境変数 `PUBLIC_BASE_URL`(オリジンのみ、`https`。ローカルのみ `http://localhost:8787` 可)を追加した。
- `OAuthProvider` は保護対象を `apiRoute` に限る。`/authorize` と `/callback` の保護は Cloudflare Access + Worker 側の JWT 検証(ADR 0001)で行っていた(**ADR 0009 で置き換え**: Access 連携は削除した)。
- リソースが増える、または認可サーバーを他サービスと共有する必要が出たら、`OAuthAuthorizationServer` + `OAuthResourceServer` の分離構成へ移行する。`ctx.props` と `ctx.auth` は両ホストで同じなので、`apiHandler` はそのまま移せる。
- `createMcpHandler` は当初 `agents/mcp/server` のものを使っていた。**ADR 0021 で `@modelcontextprotocol/server` 自身の `createMcpHandler` に移した**(`src/mcp/http-handler.ts`。Origin / Host の検証と CORS は agents と同じ値で再現し、振る舞いは変えていない)。
- MCP の保護リソースメタデータの URL は、ライブラリの仕様で `/.well-known/oauth-protected-resource/mcp`(resource のパス付き)になる。`WWW-Authenticate` の `resource_metadata` もこの URL を指す。

## 未検証の前提

確認手順と結果の記入欄は [docs/manual-verification.md](../manual-verification.md)(V01・V02、Portal 関連は P1 〜 P5、CIMD は V07)。

ADR 0001 と共通(Backlog のリフレッシュトークンのローテーション有無、KV の結果整合性)。加えて、実際の Cloudflare MCP Server Portals が DCR/CIMD のどちらで接続してくるかは未確認(M01 は DCR のみ有効。CIMD は `global_fetch_strictly_public` フラグが必要で、M07 で Portal の挙動を見て判断する)。

## 追記(2026-12-21): `tools.listChanged` を広告しない(`subscriptions/listen` で要求が待ち続ける不具合)

- 不具合: McpServer は既定で `tools.listChanged: true` を広告する。2026-07-28 のクライアントが `POST /mcp` で `subscriptions/listen` を送ると、SDK の `createMcpHandler` は購読の SSE を開いたまま返し、apiHandler は Backlog 401 の変換のために POST の応答を読み切ろうとする(`src/mcp/api-handler.ts` の `await response.text()`)ので、要求が終わらない。server 2.3.1(段 1 の版)と 2.6.0 の両方で再現した(段 1 からの既存の不具合。ADR 0021 の帰結にある「SDK のハンドラは `subscriptions/listen` を持つ」の続き)。
- 決定(cto の決裁、第 4 報の追補): `createMcpServer` で `capabilities: { tools: { listChanged: false } }` を渡し、一覧の変更を広告しない。SDK は購読を受け付けた通知の種類を広告と突き合わせて絞るので、受け付ける種類が空になり、acknowledged の通知と購読の終わりの結果をすぐに返して SSE を閉じる。
- 理由: ツールの一覧は URL クエリ(`toolsets` / `read_only`)と binding で要求ごとに決まり、接続中に変わらない。ステートレスで変更の通知を送る手段もない。`subscriptions/listen` をハンドラの手前で -32601 にする案は採らなかった。
- 帰結: `server/discover` と旧版の `initialize` の capabilities で `tools.listChanged` が `false` になる。`tools/list` の中身(`test/snapshots/tools_list.json`)は変わらない。
- 根拠: SDK の `honoredSubset` は、広告が `true` の種類だけを受け付ける。Logbutler は prompts・resources を広告しないので、どの filter でも受け付ける種類は空になり、空なら購読をすぐに閉じる(server 2.3.1 は `dist/mcp-DIH4cS6P.mjs` の 160〜168 行と 288 行、2.6.0 は `dist/listenRouter-CksYYEMh.mjs` の 91〜99 行と 231 行)。
- テスト: `test/e2e/mcp-2026.test.ts` の「E2E 12-1c」(`subscriptions/listen` の応答が 5 秒以内に返り本文を読み切れること。SubscriptionFilter の全種類を求めた場合も同じ。`server/discover` と旧版の `initialize` が `listChanged` を広告しないこと)と `test/unit/mcp-handler.test.ts`。どれも修正前に落ちることを確かめた。
- 見張り(独立レビュー Carbon、2026-12-21 の指摘を採用): resources / prompts(スキルの配信など)を足すときは、`prompts.listChanged`・`resources.listChanged`・`resources.subscribe` を広告しないこと。McpServer は `registerResource` / `registerPrompt` の初回で `listChanged: true` を既定で広告し、同じ不具合が戻る。`test/unit/mcp-handler.test.ts` の「capabilities の見張り」が、本番と同じ ALL_TOOLS の McpServer で `tools` が `{ listChanged: false }` であること、この 3 つが `true` でないことを固定している(足すと落ちる。落ちたら広告しない設計を先に決める)。
- 既知の残り(扱わない。独立レビュー Carbon、2026-12-21): 旧版レーンの JSON-RPC バッチで、同じ id の `notifications/cancelled` を同送すると、SDK は応答を送らず SSE を閉じない。`apiHandler` の `await response.text()` はクライアントが切断するまで待つ(server 2.3.1 から。`subscriptions/listen` とは別の経路)。E2E 相当の確認で、`[ping(id=1), notifications/cancelled(requestId=1)]` の POST は 4 秒待っても応答が返らず、ping だけのバッチは即座に 200 で返ることを確かめた(待ち続ける上限は未計測)。読み取りの期限・上限の設計は、段 3(`events/stream` を素通しにする変更)でまとめて扱う。
