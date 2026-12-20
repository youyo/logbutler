import { McpServer } from "@modelcontextprotocol/server";
import type { EventsExtension } from "@modelcontextprotocol/server/ext/events";
import { SERVER_NAME, SERVER_VERSION } from "../server-info";
import { type RegisterDeps, registerTools, type ToolConfig, type ToolDefinition } from "./registry";
import { ALL_TOOLS } from "./tools";

export interface McpServerDeps extends RegisterDeps {
  /** toolset と読み取り専用の設定。省略時はすべて有効。 */
  toolConfig?: ToolConfig;
  /** テスト用。省略時は ALL_TOOLS。 */
  tools?: readonly ToolDefinition[];
  /** MCP Events(ADR 0022 段 3a)。`/mcp?events=true` のときだけ api-handler が要求ごとに作って渡す。 */
  events?: EventsExtension;
}

/**
 * リクエストごとに生成する(createMcpHandler の要件。同時リクエスト間で状態を共有しない)。
 *
 * `tools.listChanged` は広告しない。McpServer の既定(true)のままだと、2026-07-28 のクライアントが送る
 * `subscriptions/listen` に SDK が終わらない SSE を返し、POST の応答を読み切る apiHandler が待ち続ける。
 * ツールの一覧は URL クエリと binding で要求ごとに決まり、接続中に変わらないので、変更の通知は要らない。
 */
export function createMcpServer(deps: McpServerDeps): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      capabilities: { tools: { listChanged: false } },
      ...(deps.events ? { extensions: [deps.events] } : {}),
    },
  );
  registerTools(
    server,
    deps.tools ?? ALL_TOOLS,
    deps.toolConfig ?? { toolsets: "all", readOnly: false },
    deps,
  );
  return server;
}
