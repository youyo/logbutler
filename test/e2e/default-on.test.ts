/**
 * MCP Events(ADR 0022)とスキルの配信(ADR 0023)は、`/mcp` の URL クエリが無くても有効。`events=false` /
 * `skills=false` で機能ごとに無効にする。既定の接続でツールと旧版のクライアントが壊れないことと、
 * `=false` が無効のときと同じ広告に戻すことを、Worker 全体への HTTP で確かめる。Backlog はモック。
 */
import { env } from "cloudflare:workers";
import { SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAuthorizationServer } from "../../src/auth/authorization-server";
import { backlogStaleKey } from "../../src/auth/backlog-stale";
import type { Env } from "../../src/env";
import { type McpToolListing, normalizeTools } from "../helpers/baseline";
import { jsonResponse, mockOutboundFetch } from "../helpers/mock-fetch";
import {
  BACKLOG_HOST,
  BACKLOG_MYSELF,
  eventsRequest,
  type FlowTarget,
  firstText,
  MCP_URL,
  mcpRequest,
  modernRequest,
  ORIGIN,
  readRpc,
  runAuthorizationFlow,
  setupMocks,
  type TokenSet,
} from "../helpers/oauth-flow";
import { isActive, isEvent, openSse, type SseSession } from "../helpers/sse";
import snapshot from "../snapshots/tools_list.json";

const EVENTS_ID = "io.modelcontextprotocol/events";
const SKILLS_ID = "io.modelcontextprotocol/skills";
const SKILL_NAMES = ["guide", "issue-create", "issue-investigate", "my-work"];
const EVENT_NAMES = ["backlog.activity", "backlog.notification"];
/** 無効にしたときの広告(Events とスキルが無い Worker と同じ)。 */
const CAPS_WITHOUT_BOTH = { tools: { listChanged: false } };
const BOTH_OFF = "events=false&skills=false";
/** SDK が受け付ける旧版(initialize あり)の、最も古い版と最も新しい版。 */
const LEGACY_VERSIONS = ["2024-10-07", "2025-11-25"];

const sessions: SseSession[] = [];
afterEach(async () => {
  // stream を閉じ切ってからモックを外す。
  await Promise.all(sessions.splice(0).map((s) => s.cancel()));
  vi.restoreAllMocks();
});

const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
/** Events の check の間隔を短くした Worker。 */
const FAST: FlowTarget = (() => {
  const provider = createAuthorizationServer(env as unknown as Env, {
    events: { checkIntervalMs: 100, maxLifetimeMs: 3_000 },
  });
  return {
    origin: ORIGIN,
    fetch: (url, init = {}) =>
      provider.fetch(new Request(url, { redirect: "manual", ...init }), env as unknown as Env, ctx),
  };
})();

async function login(): Promise<string> {
  await setupMocks();
  const flow = await runAuthorizationFlow(FAST);
  expect(flow.tokenResponse.status).toBe(200);
  const { access_token } = (await flow.tokenResponse.json()) as TokenSet;
  vi.restoreAllMocks();
  return access_token;
}

const urlOf = (query: string) => (query === "" ? MCP_URL : `${MCP_URL}?${query}`);
const optsOf = (query: string) => ({ url: urlOf(query), fetch: FAST.fetch });

interface Rpc {
  result?: Record<string, unknown>;
  error?: { code: number };
}
const rpcOf = async (res: Response) => (await readRpc(res)) as unknown as Rpc;

async function capabilities(token: string, query: string) {
  const rpc = await rpcOf(await modernRequest(token, "server/discover", {}, optsOf(query)));
  return (rpc.result as { capabilities: Record<string, unknown> }).capabilities;
}
const extensionIds = (caps: Record<string, unknown>) =>
  Object.keys((caps.extensions ?? {}) as object).sort();
const skillsList = async (token: string, query: string) =>
  rpcOf(await modernRequest(token, "skills/list", {}, optsOf(query)));
const eventsList = async (token: string, query: string) =>
  rpcOf(await eventsRequest(token, "events/list", {}, optsOf(query)));
const skillNames = (rpc: Rpc) =>
  (rpc.result as { skills: { frontmatter: { name: string } }[] }).skills
    .map((s) => s.frontmatter.name)
    .sort();
const eventNames = (rpc: Rpc) =>
  (rpc.result as { events: { name: string }[] }).events.map((e) => e.name).sort();
const toolsOf = (rpc: Rpc) =>
  normalizeTools((rpc.result as { tools: McpToolListing[] }).tools ?? []);

async function withinFiveSeconds<T>(p: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("5 秒以内に応答が返らない")), 5_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** 旧版(initialize あり)の要求。`MCP-Protocol-Version` はネゴシエートした版を付ける。 */
function legacyPost(
  token: string,
  query: string,
  version: string,
  method: string,
  params: Record<string, unknown> = {},
  extra: Record<string, string> = {},
) {
  return FAST.fetch(urlOf(query), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
      "MCP-Protocol-Version": version,
      ...extra,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

async function initialize(token: string, query: string, version: string) {
  const res = await mcpRequest(
    token,
    "initialize",
    {
      protocolVersion: version,
      capabilities: {},
      clientInfo: { name: "legacy-e2e", version: "0.0.0" },
    },
    urlOf(query),
    FAST.fetch,
  );
  expect(res.status).toBe(200);
  return (await rpcOf(res)).result as {
    protocolVersion: string;
    capabilities: Record<string, unknown>;
  };
}

it("旧版の最古と最新は、SDK の定義と一致する(SDK を更新したら見直す)", () => {
  const sorted = [...SUPPORTED_PROTOCOL_VERSIONS].sort();
  expect([sorted[0], sorted.at(-1)]).toEqual(LEGACY_VERSIONS);
});

describe("E2E: クエリなしの接続(2026-07-28)", () => {
  it("events・skills・resources(listChanged: false だけ)を広告し、tools/list は変わらず、skills/list と events/list が動く", async () => {
    const token = await login();
    const { calls } = mockOutboundFetch({});
    const caps = await capabilities(token, "");
    expect(Object.keys(caps).sort()).toEqual(["extensions", "resources", "tools"]);
    expect(extensionIds(caps)).toEqual([EVENTS_ID, SKILLS_ID]);
    expect(caps.resources).toEqual({ listChanged: false });
    expect(caps.tools).toEqual({ listChanged: false });

    const tools = await rpcOf(await modernRequest(token, "tools/list", {}, optsOf("")));
    expect(toolsOf(tools)).toEqual(snapshot);
    expect(skillNames(await skillsList(token, ""))).toEqual(SKILL_NAMES);
    expect(eventNames(await eventsList(token, ""))).toEqual(EVENT_NAMES);
    expect(calls).toHaveLength(0);
  });
});

describe("E2E: クエリなしの接続(旧版の initialize)", () => {
  it.each(LEGACY_VERSIONS)(
    "%s: ツールが使え、resources の一覧が返り、events/stream には届かない",
    async (version) => {
      const token = await login();
      const { calls } = mockOutboundFetch({
        [BACKLOG_MYSELF]: () => jsonResponse({ id: 42, userId: "alice", name: "Alice" }),
      });
      const init = await initialize(token, "", version);
      expect(init.protocolVersion).toBe(version);
      expect(init.capabilities.tools).toEqual({ listChanged: false });
      expect(init.capabilities.resources).toEqual({ listChanged: false });
      const notified = await FAST.fetch(MCP_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${token}`,
          "MCP-Protocol-Version": version,
        },
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      });
      expect(notified.status).toBe(202);

      const rpc = async (method: string, params: Record<string, unknown> = {}) =>
        rpcOf(await legacyPost(token, "", version, method, params));
      expect(toolsOf(await rpc("tools/list"))).toEqual(snapshot);
      const resources = await rpc("resources/list");
      expect(resources.error).toBeUndefined();
      expect(resources.result?.resources).toEqual([]);
      const templates = await rpc("resources/templates/list");
      expect(templates.error).toBeUndefined();
      expect(Array.isArray(templates.result?.resourceTemplates)).toBe(true);
      expect(calls).toHaveLength(0);

      const called = await readRpc(
        await legacyPost(token, "", version, "tools/call", {
          name: "logbutler_user_me",
          arguments: {},
        }),
      );
      expect(called.result?.isError).toBeFalsy();
      expect(JSON.parse(firstText(called))).toMatchObject({ user_id: "alice" });

      const before = calls.length;
      const stream = await legacyPost(
        token,
        "",
        version,
        "events/stream",
        { name: "backlog.notification", arguments: {} },
        { "Mcp-Method": "events/stream", "Mcp-Name": "backlog.notification" },
      );
      expect((await rpcOf(stream)).error?.code).toBe(-32601);
      expect(calls).toHaveLength(before);
    },
  );
});

describe("E2E: クエリなしの subscriptions/listen が待ち続けない", () => {
  it("全種類の filter でも 5 秒以内に返る。Backlog は呼ばれない", async () => {
    const token = await login();
    const { calls } = mockOutboundFetch({});
    const text = await withinFiveSeconds(
      modernRequest(
        token,
        "subscriptions/listen",
        {
          notifications: {
            toolsListChanged: true,
            promptsListChanged: true,
            resourcesListChanged: true,
            resourceSubscriptions: ["skill://guide/SKILL.md"],
          },
        },
        optsOf(""),
      ).then(async (res) => {
        expect(res.status).toBe(200);
        return res.text();
      }),
    );
    expect(text).toContain('"method":"notifications/subscriptions/acknowledged"');
    expect(text).toContain('"resultType":"complete"');
    expect(calls).toHaveLength(0);
  });
});

describe("E2E: events=false&skills=false は、両方が無い広告に戻す", () => {
  it("server/discover の capabilities は tools だけで、events/list と skills/list は -32601", async () => {
    const token = await login();
    const { calls } = mockOutboundFetch({});
    expect(await capabilities(token, BOTH_OFF)).toEqual(CAPS_WITHOUT_BOTH);
    expect((await eventsList(token, BOTH_OFF)).error?.code).toBe(-32601);
    expect((await skillsList(token, BOTH_OFF)).error?.code).toBe(-32601);
    const tools = await rpcOf(await modernRequest(token, "tools/list", {}, optsOf(BOTH_OFF)));
    expect(toolsOf(tools)).toEqual(snapshot);
    expect(calls).toHaveLength(0);
  });

  it.each(LEGACY_VERSIONS)("%s の initialize の capabilities も tools だけ", async (version) => {
    const token = await login();
    expect((await initialize(token, BOTH_OFF, version)).capabilities).toEqual(CAPS_WITHOUT_BOTH);
  });
});

describe("E2E: 片方だけ false なら、もう片方だけが出る", () => {
  it("events=false はスキルだけ", async () => {
    const token = await login();
    mockOutboundFetch({});
    const caps = await capabilities(token, "events=false");
    expect(extensionIds(caps)).toEqual([SKILLS_ID]);
    expect(caps.resources).toEqual({ listChanged: false });
    expect(skillNames(await skillsList(token, "events=false"))).toEqual(SKILL_NAMES);
    expect((await eventsList(token, "events=false")).error?.code).toBe(-32601);
  });

  it("skills=false は Events だけ(resources も出ない)", async () => {
    const token = await login();
    mockOutboundFetch({});
    const caps = await capabilities(token, "skills=false");
    expect(extensionIds(caps)).toEqual([EVENTS_ID]);
    expect(caps.resources).toBeUndefined();
    expect(eventNames(await eventsList(token, "skills=false"))).toEqual(EVENT_NAMES);
    expect((await skillsList(token, "skills=false")).error?.code).toBe(-32601);
  });
});

describe("E2E: クエリなしの events/stream", () => {
  const notificationMock = (notifications: { id: number }[]) => ({
    [`GET ${BACKLOG_HOST}/api/v2/notifications`]: () =>
      jsonResponse([...notifications].sort((a, b) => b.id - a.id)),
  });
  const stream = (token: string, query: string) =>
    eventsRequest(
      token,
      "events/stream",
      { name: "backlog.notification", arguments: {} },
      optsOf(query),
    );
  const markStale = async (token: string) => {
    const [userId, grantId] = token.split(":");
    await env.OAUTH_KV.put(backlogStaleKey(userId as string, grantId as string), "1", {
      expirationTtl: 60,
    });
  };

  it("読み切らずに流れ、開いたあとの新着が届く", async () => {
    const token = await login();
    const notifications = [{ id: 500 }];
    mockOutboundFetch(notificationMock(notifications));
    const res = await stream(token, "");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const sub = openSse(res);
    sessions.push(sub);
    await sub.until(isActive);
    notifications.push({ id: 501 });
    const got = await sub.until(isEvent);
    expect(got[got.length - 1].params.data.notification_id).toBe(501);
  });

  it("push だけ: events/poll と events/subscribe は受け付けず、Backlog を呼ばない", async () => {
    const token = await login();
    const { calls } = mockOutboundFetch(notificationMock([]));
    for (const [method, code] of [
      ["events/poll", -32026],
      ["events/subscribe", -32602],
    ] as const) {
      const res = await eventsRequest(
        token,
        method,
        { name: "backlog.notification", arguments: {} },
        optsOf(""),
      );
      const rpc = await rpcOf(res);
      expect(res.status).toBe(200);
      expect(rpc.result).toBeUndefined();
      expect(rpc.error?.code).toBe(code);
    }
    expect(calls).toHaveLength(0);
  });

  it("開く前の検査が効く: stale の印があれば HTTP 401 にし、Backlog を呼ばない", async () => {
    const token = await login();
    await markStale(token);
    const { calls } = mockOutboundFetch(notificationMock([]));
    const res = await stream(token, "");
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
    expect(calls).toHaveLength(0);
  });

  it("events=false では流す経路に入らない(stale の印があっても 401 にせず -32601)", async () => {
    const token = await login();
    await markStale(token);
    const { calls } = mockOutboundFetch(notificationMock([]));
    const res = await stream(token, "events=false");
    expect(res.status).not.toBe(401);
    expect(res.headers.get("content-type")).not.toContain("text/event-stream");
    expect((await rpcOf(res)).error?.code).toBe(-32601);
    expect(calls).toHaveLength(0);
  });
});

describe("E2E: 絞った接続(toolsets=user&read_only=true。events と skills は指定しない)", () => {
  const QUERY = "toolsets=user&read_only=true";

  it("400 にならず、スキルは公開されるツールで出し分けられ、Events は出る", async () => {
    const token = await login();
    mockOutboundFetch({});
    const discover = await modernRequest(token, "server/discover", {}, optsOf(QUERY));
    expect(discover.status).toBe(200);
    const caps = ((await rpcOf(discover)).result as { capabilities: Record<string, unknown> })
      .capabilities;
    expect(extensionIds(caps)).toEqual([EVENTS_ID, SKILLS_ID]);
    expect(eventNames(await eventsList(token, QUERY))).toEqual(EVENT_NAMES);
    // 必須のツールが欠けるスキルは配らず、guide の末尾に使えないツールが並ぶ。
    expect(skillNames(await skillsList(token, QUERY))).toEqual(["guide"]);
    const read = await rpcOf(
      await modernRequest(
        token,
        "resources/read",
        { uri: "skill://guide/SKILL.md" },
        { ...optsOf(QUERY), headers: { "Mcp-Name": "skill://guide/SKILL.md" } },
      ),
    );
    const text = (read.result as { contents: { text: string }[] }).contents[0]?.text ?? "";
    const unavailable = text.slice(text.indexOf("## この接続で使えないツール"));
    expect(unavailable).toContain("`logbutler_project_list`");
    expect(unavailable).not.toContain("`logbutler_user_me`");
  });
});

describe("E2E: events / skills の値", () => {
  it.each(["events=true&skills=true", "events=&skills=", "events=TRUE&skills=True"])(
    "%s は両方が有効",
    async (query) => {
      const token = await login();
      expect(extensionIds(await capabilities(token, query))).toEqual([EVENTS_ID, SKILLS_ID]);
    },
  );

  it.each([
    "events=no",
    "skills=0",
    "event=false",
    "skill=false",
    "events=false&events=false",
    "skills=false&skills=true",
  ])("%s は 400 invalid_query で、Backlog を呼ばない", async (query) => {
    const token = await login();
    const { calls } = mockOutboundFetch({});
    const res = await modernRequest(token, "tools/list", {}, optsOf(query));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_query" });
    expect(calls).toHaveLength(0);
  });
});
