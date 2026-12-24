import { McpServer } from "@modelcontextprotocol/server";
import type { EventsExtension } from "@modelcontextprotocol/server/ext/events";
import { SERVER_NAME, SERVER_VERSION } from "../server-info";
import { createSkillsExtension } from "../skills/extension";
import {
  type RegisterDeps,
  registerTools,
  selectTools,
  type ToolConfig,
  type ToolDefinition,
} from "./registry";
import { ALL_TOOLS } from "./tools";

export interface McpServerDeps extends RegisterDeps {
  /** toolset と読み取り専用の設定。省略時はすべて有効。 */
  toolConfig?: ToolConfig;
  /** テスト用。省略時は ALL_TOOLS。 */
  tools?: readonly ToolDefinition[];
  /**
   * スキルの配信(ADR 0023)。この引数の省略時は無効で、resources も extensions も広告しない。
   * `/mcp` の既定は有効で、api-handler が URL クエリの解釈(opt-in.ts)の結果を渡す。
   */
  skills?: boolean;
  /** MCP Events(ADR 0022 段 3a・3b)。`/mcp` で有効(既定。`events=false` で無効)なら、api-handler が要求ごとに作って渡す。 */
  events?: EventsExtension;
}

/**
 * リクエストごとに生成する(createMcpHandler の要件。同時リクエスト間で状態を共有しない)。
 *
 * `tools.listChanged` は広告しない。McpServer の既定(true)のままだと、2026-07-28 のクライアントが送る
 * `subscriptions/listen` に SDK が終わらない SSE を返し、POST の応答を読み切る apiHandler が待ち続ける。
 * ツールの一覧は URL クエリと binding で要求ごとに決まり、接続中に変わらないので、変更の通知は要らない。
 * スキル(ADR 0023)も同じで、本文はデプロイでしか変わらず、出し分けは接続 URL で決まる。
 */
export function createMcpServer(deps: McpServerDeps): McpServer {
  const tools = deps.tools ?? ALL_TOOLS;
  const toolConfig = deps.toolConfig ?? { toolsets: "all", readOnly: false };
  const extensions = [
    ...(deps.events ? [deps.events] : []),
    // スキルは、その要求で実際に公開されるツールで出し分ける(ALL_TOOLS では判定しない)。
    ...(deps.skills
      ? [createSkillsExtension(new Set(selectTools(tools, toolConfig).map((t) => t.name)))]
      : []),
  ];
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      // スキルが resources のテンプレートを登録すると、McpServer は resources.listChanged: true を既定で広告する。
      // tools と同じ理由(subscriptions/listen の SSE を閉じさせる)で false を先に入れる。subscribe は広告しない。
      // skills が無効なら resources のキーそのものを出さない(スキルの無いサーバーと同じ広告にする)。
      capabilities: deps.skills
        ? { tools: { listChanged: false }, resources: { listChanged: false } }
        : { tools: { listChanged: false } },
      ...(extensions.length > 0 ? { extensions } : {}),
    },
  );
  registerTools(server, tools, toolConfig, deps);
  return server;
}
