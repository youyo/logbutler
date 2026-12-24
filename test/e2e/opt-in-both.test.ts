/**
 * Events(`events`。ADR 0022)とスキル(`skills`。ADR 0023)を同じ接続で使ったときの挙動を、
 * Worker 全体への HTTP で確かめる。両方を指定すれば両方が動き、片方を false にすればそちらは出ない。Backlog はモック。
 */
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAuthorizationServer } from "../../src/auth/authorization-server";
import type { Env } from "../../src/env";
import { jsonResponse, mockOutboundFetch } from "../helpers/mock-fetch";
import {
  BACKLOG_HOST,
  eventsRequest,
  type FlowTarget,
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

const EVENTS_ID = "io.modelcontextprotocol/events";
const SKILLS_ID = "io.modelcontextprotocol/skills";
const BOTH = "skills=true&events=true";
const SKILL_NAMES = ["guide", "issue-create", "issue-investigate", "my-work"];
const EVENT_NAMES = ["backlog.activity", "backlog.notification"];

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

const optsOf = (query: string) => ({ url: `${MCP_URL}?${query}`, fetch: FAST.fetch });

interface Rpc {
  result?: Record<string, unknown>;
  error?: { code: number };
}
const rpcOf = async (res: Response) => (await readRpc(res)) as unknown as Rpc;

async function capabilities(token: string, query: string) {
  const rpc = await rpcOf(await modernRequest(token, "server/discover", {}, optsOf(query)));
  return (rpc.result as { capabilities: Record<string, unknown> }).capabilities;
}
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

describe("E2E: skills=true と events=true の併用", () => {
  it.each([BOTH, "events=true&skills=true"])(
    "%s で両方の capability が出て、skills/list と events/list が動く。listChanged / subscribe は広告しない",
    async (query) => {
      const token = await login();
      const { calls } = mockOutboundFetch({});
      const caps = await capabilities(token, query);
      expect(Object.keys(caps.extensions as object).sort()).toEqual([EVENTS_ID, SKILLS_ID]);
      expect(caps.tools).toEqual({ listChanged: false });
      expect(caps.resources).toEqual({ listChanged: false });

      expect(skillNames(await skillsList(token, query))).toEqual(SKILL_NAMES);
      expect(eventNames(await eventsList(token, query))).toEqual(EVENT_NAMES);
      const tools = await readRpc(await modernRequest(token, "tools/list", {}, optsOf(query)));
      const plain = await readRpc(await mcpRequest(token, "tools/list"));
      expect(tools.result?.tools?.map((t) => t.name)).toEqual(
        plain.result?.tools?.map((t) => t.name),
      );
      expect(calls).toHaveLength(0);
    },
  );

  it("skills=true&events=false なら Events は出ない", async () => {
    const token = await login();
    mockOutboundFetch({});
    const query = "skills=true&events=false";
    const caps = await capabilities(token, query);
    expect(Object.keys(caps.extensions as object)).toEqual([SKILLS_ID]);
    expect(skillNames(await skillsList(token, query))).toEqual(SKILL_NAMES);
    expect((await eventsList(token, query)).error?.code).toBe(-32601);
  });

  it("events=true&skills=false ならスキルも resources も出ない", async () => {
    const token = await login();
    mockOutboundFetch({});
    const query = "events=true&skills=false";
    const caps = await capabilities(token, query);
    expect(Object.keys(caps.extensions as object)).toEqual([EVENTS_ID]);
    expect(caps.resources).toBeUndefined();
    expect(eventNames(await eventsList(token, query))).toEqual(EVENT_NAMES);
    expect((await skillsList(token, query)).error?.code).toBe(-32601);
  });

  it("併用しても events/stream は読み切らずに流れ、subscriptions/listen は待ち続けない", async () => {
    const token = await login();
    const notifications = [{ id: 500 }];
    mockOutboundFetch({
      [`GET ${BACKLOG_HOST}/api/v2/notifications`]: () =>
        jsonResponse([...notifications].sort((a, b) => b.id - a.id)),
    });
    const res = await eventsRequest(
      token,
      "events/stream",
      { name: "backlog.notification", arguments: {} },
      optsOf(BOTH),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const sub = openSse(res);
    sessions.push(sub);
    await sub.until(isActive);
    notifications.push({ id: 501 });
    const got = await sub.until(isEvent);
    expect(got[got.length - 1].params.data.notification_id).toBe(501);

    const listen = await modernRequest(
      token,
      "subscriptions/listen",
      { notifications: { toolsListChanged: true, resourcesListChanged: true } },
      optsOf(BOTH),
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const text = await Promise.race([
      listen.text(),
      new Promise<string>((_, reject) => {
        timer = setTimeout(() => reject(new Error("5 秒で返らない")), 5_000);
      }),
    ]).finally(() => clearTimeout(timer));
    expect(text).toContain('"resultType":"complete"');
  });

  it("併用しても backlog.activity の scope=space が流れる", async () => {
    const token = await login();
    const inProject = (id: number) => ({
      id,
      type: 2,
      created: "2026-12-20T01:02:03Z",
      createdUser: { id: 7 },
      content: { key_id: 12 },
      project: { id: 10, projectKey: "PROJ" },
    });
    const activities = [inProject(100)];
    mockOutboundFetch({
      [`GET ${BACKLOG_HOST}/api/v2/space/activities`]: () =>
        jsonResponse([...activities].sort((a, b) => b.id - a.id)),
    });
    const res = await eventsRequest(
      token,
      "events/stream",
      { name: "backlog.activity", arguments: { scope: "space" } },
      optsOf(BOTH),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const sub = openSse(res);
    sessions.push(sub);
    await sub.until(isActive);
    activities.push(inProject(101));
    const got = await sub.until(isEvent);
    expect(got[got.length - 1].params.data).toMatchObject({
      activity_id: 101,
      project_key: "PROJ",
      issue_key: "PROJ-12",
    });
  });
});
