# ADR 0020: 公開ツール名を 40 文字以内にする(`issue_attachment_prepare` への改名)

- 状態: 採用(2026-12-12。ユーザー承認と cto の決裁済み)
- 関連: ADR 0018(添付アップロードの URL 経路。**本 ADR でツール名を変更**)、ADR 0004(出力・エラー形式)、ADR 0009(Access 連携は持たない)、`test/unit/tool-name-convention.test.ts`

## 背景

Cloudflare の MCP server portals(以下 Portal)に Logbutler を載せると、「ツール名が 40 文字を超えている」という警告が出た。該当は `logbutler_issue_attachment_upload_prepare`(41 文字)の 1 つだけだった。

Portal の docs(<https://developers.cloudflare.com/cloudflare-one/access-controls/ai-controls/mcp-portals/>)の記載は 2 つ。

- alias(Portal で付けるツールの別名)は 1〜40 文字で、`^[a-zA-Z0-9]+([_-][a-zA-Z0-9]+)*$` に合うこと。
- Portal 越しの公開名は `{server_id}_{original_name}`(サーバー ID を前に付ける)。

警告の閾値が「上流のツール名そのもの 40 文字」かどうかは docs に書かれていない。観測からの推測(未検証の前提 1)。

## 決定

- **公開ツール名は 40 文字以内**にする。定数 `MAX_TOOL_NAME_LENGTH = 40`(根拠の docs URL をコメントで添える)。
- **形式は `^[a-zA-Z0-9]+([_-][a-zA-Z0-9]+)*$`** に合わせる。これは **Portal で alias なしでもそのまま通る形にそろえる、自分たちの規約**。docs 上は alias の制約であり、上流(MCP サーバー)のツール名の制約ではない。
- **接頭辞は `logbutler_`**(従来どおり)。
- `ALL_TOOLS` の全ツール名について、この 3 点を `test/unit/tool-name-convention.test.ts` で検査する。違反したときは、どのツールが何文字だったかがメッセージに出る。
- `logbutler_issue_attachment_upload_prepare`(41 文字)を **`logbutler_issue_attachment_prepare`(34 文字)に改名**する。旧名は別名でも残さず、完全に消す。名前から `upload` が消えるため、prepare の description の先頭を「アップロード用 URL(`upload_url`)を発行するツール」と分かる文にした(`Issue an upload URL (upload_url) for attaching a file without base64: ...`)。
- 改名後の最長は `logbutler_issue_attachment_download`(35 文字)。
- 引数・応答の形・カテゴリ・注釈は変えない。ほかのツールは改名しない。
- **`SERVER_VERSION` は 0.1.0 のまま据え置く**。0.x の間は公開ツール名の変更を ADR で記録する。

## 理由

- 40 は docs に根拠がある唯一の数字。alias の上限であり、alias を付けずに済むよう、元のツール名もそれに収める。
- クライアント側が付ける接頭辞(`mcp__<server>__` など)や、Portal の `{server_id}_` は、上流から決められない。上流で守れるのは自分のツール名の長さだけ。
- 64 文字を上限とする報告があるが、報告ベースで未確認。docs に根拠がないので、検査の数字には使わない。

## 却下した案

- **上限を 35 文字にする**: docs に根拠のない数字で、現在の最長(35 文字の `issue_attachment_download`)も改名対象になる。
- **「サーバー ID を付けて 64 文字以内」の assert**: サーバー ID は利用者が Portal で決める値で、上流から分からない。64 文字は報告ベースで未確認。
- **旧名を別名として残す**: 41 文字の名前が `tools/list` に残り、警告を消す目的を果たさない。
- **ADR 0018 への追記だけで済ませる**: 名前の規約は全ツールに掛かる。テストで固定し、将来のツール追加でも守られるようにするため、独立した ADR にする。

## 旧名を消す理由

- 別名を残すと 41 文字の名前が `tools/list` に残り、警告が消えない。
- ツールの追加(ADR 0018)から 1 か月弱で、logvalet 互換の対象でもない(logvalet にないツール)。
- MCP クライアントは接続のたびに `tools/list` を取り直すので、旧名を覚えたままにはならない。

## 下流への影響

- 下流でデプロイすると、`tools/list` から旧名が消え、新名が出る。
- Portal で旧名を指定している設定(ツール別の有効化・無効化、alias)は、新名で付け直す。MCP クライアント側にツール名ごとの許可リスト(自動承認の設定など)があれば、そちらも付け直す。
- R2 の binding(`UPLOAD_BUCKET`)がない Worker は、従来どおり prepare を公開しない(ADR 0018)。

## 適用範囲

- 公開する全ツール(`ALL_TOOLS`)。ツールを足す・改名するときは、先にこの規約に収める。
- 影響を受けた名前は `logbutler_issue_attachment_prepare` の 1 つ。

## 再審議条件

- Portal の警告の閾値や alias の規則が docs で変わったとき。
- V27 で、改名後も警告が残ったとき。
- 64 文字などの別の上限が、docs に根拠つきで示されたとき。

## 未検証の前提

確認手順は [docs/manual-verification.md](../manual-verification.md) の V27。

1. 警告の閾値は、上流のツール名の 40 文字である(観測からの推測)。`{server_id}_` を付けた後の長さで判定している場合、40 文字以内でも警告が出る可能性がある(V27)。
   - **確認済み(2026-12-12)**: 下流でこの改名を取り込んでデプロイしたあと、Portal の画面で「40 文字を超えている」警告が消えたことを利用者が確かめた(V27 合格)。閾値は上流のツール名の長さという推測と矛盾しない。再審議条件には当たらない。
