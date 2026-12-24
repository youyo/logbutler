/**
 * MCP Events(段 3a。ADR 0022)を Worker 全体への HTTP(OAuthProvider → apiHandler → SDK)で確かめる。
 * Backlog はモック。check の間隔と最大寿命は、サーバーを作るときのコードの引数で短くする(環境変数にしない。ADR 0008)。
 */
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAuthorizationServer } from "../../src/auth/authorization-server";
import { backlogStaleKey } from "../../src/auth/backlog-stale";
import type { Env } from "../../src/env";
import type { EventsRuntimeOptions } from "../../src/events/lifetime";
import { jsonResponse, mockOutboundFetch, type RecordedCall } from "../helpers/mock-fetch";
import {
  BACKLOG_HOST,
  eventsRequest,
  type FlowTarget,
  MCP_URL,
  modernRequest,
  ORIGIN,
  readRpc,
  runAuthorizationFlow,
  setupMocks,
  type TokenSet,
} from "../helpers/oauth-flow";
import {
  isActive,
  isEvent,
  isEventsError,
  isTerminated,
  openSse,
  type SseSession,
} from "../helpers/sse";

const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const EVENTS_URL = `${MCP_URL}?events=true`;
const API = `${BACKLOG_HOST}/api/v2`;

const sessions: SseSession[] = [];
afterEach(async () => {
  // stream を閉じ切ってからモックを外す(残ったタイマーがモックの外れた fetch を呼ばないように)。
  await Promise.all(sessions.splice(0).map((s) => s.cancel()));
  vi.restoreAllMocks();
});

function makeTarget(runtime: EventsRuntimeOptions): FlowTarget {
  const provider = createAuthorizationServer(env as unknown as Env, { events: runtime });
  return {
    origin: ORIGIN,
    fetch: (url, init = {}) =>
      provider.fetch(new Request(url, { redirect: "manual", ...init }), env as unknown as Env, ctx),
  };
}

const FAST = makeTarget({ checkIntervalMs: 100, maxLifetimeMs: 3_000 });

interface FakeActivity {
  id: number;
  type: number;
  created?: string;
  createdUser?: Record<string, unknown> | null;
  content?: Record<string, unknown> | null;
}

/** Backlog のモック。activities / notifications は配列を書き換えると次の check に反映される。 */
function fakeBacklog() {
  const s = {
    activities: [] as FakeActivity[],
    notifications: [] as ({ id: number } & Record<string, unknown>)[],
    /** GET /space/activities(scope=space)が返すアクティビティ。 */
    spaceActivities: [] as (FakeActivity & { project?: Record<string, unknown> | null })[],
    spaceStatus: 200,
    /** 次の /space/activities 取得で返す応答(先頭から 1 つずつ使う)。 */
    spaceOverrides: [] as (() => Response)[],
    /** 次の activities 取得で返す応答(先頭から 1 つずつ使う)。 */
    activityOverrides: [] as (() => Response)[],
    projectStatus: 200,
    /** 2 つめのプロジェクト(PROJ2、id 11)のアクティビティと、次の取得で返す応答。 */
    activities2: [] as FakeActivity[],
    activity2Overrides: [] as (() => Response)[],
  };
  const listed = <T extends { id: number }>(items: T[], call: RecordedCall, desc = true): T[] => {
    const q = new URL(call.url).searchParams;
    const maxId = q.get("maxId") === null ? undefined : Number(q.get("maxId"));
    const count = Number(q.get("count") ?? 20);
    const sorted = desc ? [...items].sort((a, b) => b.id - a.id) : items;
    return sorted.filter((i) => maxId === undefined || i.id <= maxId).slice(0, count);
  };
  const handlers = {
    [`GET ${API}/users/myself`]: () => jsonResponse({ id: 42, userId: "alice", name: "Alice" }),
    [`GET ${API}/projects/PROJ`]: () =>
      s.projectStatus === 200
        ? jsonResponse({ id: 10, projectKey: "PROJ", name: "SECRET PROJECT NAME" })
        : jsonResponse({ errors: [{ message: "x", code: 6 }] }, s.projectStatus),
    [`GET ${API}/projects/10/activities`]: (call: RecordedCall) => {
      const override = s.activityOverrides.shift();
      if (override) return override();
      return jsonResponse(listed(s.activities, call));
    },
    [`GET ${API}/projects/PROJ2`]: () =>
      jsonResponse({ id: 11, projectKey: "PROJ2", name: "SECRET PROJECT NAME 2" }),
    [`GET ${API}/projects/11/activities`]: (call: RecordedCall) => {
      const override = s.activity2Overrides.shift();
      if (override) return override();
      return jsonResponse(listed(s.activities2, call));
    },
    [`GET ${API}/notifications`]: (call: RecordedCall) =>
      jsonResponse(listed(s.notifications, call, false)),
    [`GET ${API}/space/activities`]: (call: RecordedCall) => {
      const override = s.spaceOverrides.shift();
      if (override) return override();
      return s.spaceStatus === 200
        ? jsonResponse(listed(s.spaceActivities, call))
        : jsonResponse({ errors: [{ message: "x" }] }, s.spaceStatus);
    },
  };
  return { s, handlers };
}

async function login(
  target: FlowTarget = FAST,
  mocks: Parameters<typeof setupMocks>[0] = {},
): Promise<string> {
  await setupMocks(mocks);
  const flow = await runAuthorizationFlow(target);
  expect(flow.tokenResponse.status).toBe(200);
  const { access_token } = (await flow.tokenResponse.json()) as TokenSet;
  vi.restoreAllMocks();
  return access_token;
}

function stream(
  token: string,
  name: string,
  args: Record<string, unknown>,
  opts: { cursor?: string; target?: FlowTarget } = {},
) {
  return eventsRequest(
    token,
    "events/stream",
    { name, arguments: args, ...(opts.cursor === undefined ? {} : { cursor: opts.cursor }) },
    { url: EVENTS_URL, fetch: (opts.target ?? FAST).fetch },
  );
}

function sse(res: Response): SseSession {
  expect(res.headers.get("content-type")).toContain("text/event-stream");
  const s = openSse(res);
  sessions.push(s);
  return s;
}

const ACTIVITY_ARGS = { scope: "project", project_keys: ["PROJ"] };
const activitiesCalls = (calls: RecordedCall[]) =>
  calls.filter((c) => c.url.startsWith(`${API}/projects/10/activities`));

const issueUpdated = (id: number): FakeActivity => ({
  id,
  type: 2,
  created: "2026-12-20T01:02:03Z",
  createdUser: { id: 7, name: "SECRET USER NAME", mailAddress: "secret@example.com" },
  content: {
    key_id: 12,
    summary: "SECRET SUMMARY",
    description: "SECRET DESCRIPTION",
    comment: { id: 1, content: "SECRET COMMENT" },
  },
});

describe("E2E: Events の URL クエリ(既定は有効。events=false で無効)", () => {
  it("events=false なら capability を宣言せず、events/list は未対応(404 / -32601)", async () => {
    const token = await login();
    mockOutboundFetch(fakeBacklog().handlers);
    const off = { url: `${MCP_URL}?events=false`, fetch: FAST.fetch };
    const discover = await modernRequest(token, "server/discover", {}, off);
    expect(JSON.stringify(await readRpc(discover))).not.toContain("io.modelcontextprotocol/events");
    const list = await eventsRequest(token, "events/list", {}, off);
    expect(list.status).toBe(404);
    expect((await readRpc(list)).error?.code).toBe(-32601);
  });

  it.each(["events=yes", "event=true", "Events=true", "events=true&events=true"])(
    "%s は 400 invalid_query",
    async (query) => {
      const token = await login();
      const res = await modernRequest(
        token,
        "tools/list",
        {},
        {
          url: `${MCP_URL}?${query}`,
          fetch: FAST.fetch,
        },
      );
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: "invalid_query" });
    },
  );

  it("events=true なら capability を宣言し、events/list に 2 種類(push だけ・beta)が出る。ツールの一覧は変わらない", async () => {
    const token = await login();
    const { handlers } = fakeBacklog();
    const { calls } = mockOutboundFetch(handlers);
    const discover = await modernRequest(
      token,
      "server/discover",
      {},
      {
        url: EVENTS_URL,
        fetch: FAST.fetch,
      },
    );
    expect(JSON.stringify(await readRpc(discover))).toContain("io.modelcontextprotocol/events");

    const list = await eventsRequest(
      token,
      "events/list",
      {},
      { url: EVENTS_URL, fetch: FAST.fetch },
    );
    expect(list.status).toBe(200);
    const result = (await readRpc(list)).result as unknown as {
      events: { name: string; delivery: string[]; description: string; inputSchema: unknown }[];
    };
    expect(result.events.map((e) => e.name).sort()).toEqual([
      "backlog.activity",
      "backlog.notification",
    ]);
    for (const e of result.events) {
      expect(e.delivery).toEqual(["push"]);
      expect(e.description).toMatch(/beta/i);
    }
    const tools = await modernRequest(
      token,
      "tools/list",
      {},
      { url: EVENTS_URL, fetch: FAST.fetch },
    );
    expect((await readRpc(tools)).result?.tools?.length).toBe(89);
    expect(calls).toHaveLength(0);
  });

  it("events=true でも subscriptions/listen は待ち続けない", async () => {
    const token = await login();
    mockOutboundFetch(fakeBacklog().handlers);
    const res = await modernRequest(
      token,
      "subscriptions/listen",
      { notifications: { toolsListChanged: true } },
      { url: EVENTS_URL, fetch: FAST.fetch },
    );
    const text = await Promise.race([
      res.text(),
      new Promise<string>((_, reject) =>
        setTimeout(() => reject(new Error("5 秒で返らない")), 5_000),
      ),
    ]);
    expect(text).toContain('"resultType":"complete"');
  });

  it("JSON-RPC バッチや旧版レーンからは events/stream に届かない(開く前の検査を迂回できない。Backlog を呼ばない)", async () => {
    const token = await login();
    const { calls } = mockOutboundFetch(fakeBacklog().handlers);
    const call = {
      jsonrpc: "2.0",
      id: 1,
      method: "events/stream",
      params: { name: "backlog.notification", arguments: {} },
    };
    const post = (version: string, body: unknown) =>
      FAST.fetch(EVENTS_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${token}`,
          "MCP-Protocol-Version": version,
          "Mcp-Method": "events/stream",
          "Mcp-Name": "backlog.notification",
        },
        body: JSON.stringify(body),
      });
    const modernBatch = await post("2026-07-28", [
      {
        ...call,
        params: {
          ...call.params,
          _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" },
        },
      },
    ]);
    expect(modernBatch.status).toBe(400);
    expect(await modernBatch.text()).toContain("-32600");
    for (const body of [[call], call]) {
      const legacy = await post("2025-06-18", body);
      expect(await legacy.text()).toContain("-32601");
    }
    expect(calls).toHaveLength(0);
  });

  it("events/stream に Mcp-Name が無ければ 400 / -32020(server 2.6.0)", async () => {
    const token = await login();
    const { calls } = mockOutboundFetch(fakeBacklog().handlers);
    const res = await eventsRequest(
      token,
      "events/stream",
      { name: "backlog.activity", arguments: ACTIVITY_ARGS },
      { url: EVENTS_URL, fetch: FAST.fetch, headers: { "Mcp-Name": null } },
    );
    expect(res.status).toBe(400);
    expect((await readRpc(res)).error?.code).toBe(-32020);
    expect(calls).toHaveLength(0);
  });
});

describe("E2E: backlog.activity の stream", () => {
  it("初回は「今から」(0 件でも null でない cursor)。そのあと複数回の check で新着だけを最小の項目で届ける", async () => {
    const token = await login();
    const { s, handlers } = fakeBacklog();
    s.activities.push(issueUpdated(100));
    const { calls } = mockOutboundFetch(handlers);

    const res = await stream(token, "backlog.activity", ACTIVITY_ARGS);
    expect(res.status).toBe(200);
    const sub = sse(res);
    const [active] = await sub.until(isActive);
    expect(typeof active.params.cursor).toBe("string");
    expect(active.params.cursor.length).toBeGreaterThan(0);

    s.activities.push(issueUpdated(101));
    const got = await sub.until(isEvent);
    const event = got[got.length - 1];
    expect(event.params.eventId).toBe("example.backlog.com:activity:10:101");
    expect(event.params.data).toEqual({
      activity_id: 101,
      type: 2,
      type_name: "issue_updated",
      category: "issue",
      project_key: "PROJ",
      created: "2026-12-20T01:02:03Z",
      created_user_id: 7,
      issue_key: "PROJ-12",
      url: "https://example.backlog.com/view/PROJ-12",
    });
    expect(JSON.stringify(got)).not.toMatch(/SECRET|mailAddress/);

    // さらに check が回る(位置は 101 まで進んでいるので、100 と 101 はもう届かない)
    const before = activitiesCalls(calls).length;
    await new Promise((r) => setTimeout(r, 450));
    expect(activitiesCalls(calls).length).toBeGreaterThan(before + 1);
    s.activities.push(issueUpdated(102));
    const more = await sub.until(isEvent);
    expect(more.filter(isEvent).map((m) => m.params.data.activity_id)).toEqual([102]);
    // 書き込み・既読化などの API は呼ばない
    expect(calls.every((c) => c.method === "GET")).toBe(true);
  });

  it("cursor を付けて再接続すると、位置より後ろを最初に届ける", async () => {
    const token = await login();
    const { s, handlers } = fakeBacklog();
    s.activities.push(issueUpdated(100));
    mockOutboundFetch(handlers);
    const first = sse(await stream(token, "backlog.activity", ACTIVITY_ARGS));
    const [active] = await first.until(isActive);
    await first.cancel();

    s.activities.push(issueUpdated(101), issueUpdated(102));
    const second = sse(
      await stream(token, "backlog.activity", ACTIVITY_ARGS, { cursor: active.params.cursor }),
    );
    const replay = await second.until((m) => isEvent(m) && m.params.data.activity_id === 102);
    expect(replay.filter(isEvent).map((m) => m.params.data.activity_id)).toEqual([101, 102]);
  });

  it("arguments の違う cursor は invalidParams(-32602)で、Backlog を 1 回も呼ばない", async () => {
    const token = await login();
    const { s, handlers } = fakeBacklog();
    mockOutboundFetch(handlers);
    const first = sse(await stream(token, "backlog.activity", ACTIVITY_ARGS));
    const [active] = await first.until(isActive);
    await first.cancel();
    vi.restoreAllMocks();

    const { calls } = mockOutboundFetch(handlers);
    s.activities.push(issueUpdated(1));
    const res = await stream(
      token,
      "backlog.activity",
      { ...ACTIVITY_ARGS, categories: ["wiki"] },
      { cursor: active.params.cursor },
    );
    expect(res.headers.get("content-type")).toContain("application/json");
    expect((await readRpc(res)).error?.code).toBe(-32602);
    const broken = await stream(token, "backlog.activity", ACTIVITY_ARGS, { cursor: "!!broken" });
    expect((await readRpc(broken)).error?.code).toBe(-32602);
    expect(calls).toHaveLength(0);
  });

  it.each([
    ["scope=space に project_keys", { scope: "space", project_keys: ["PROJ"] }],
    ["project_keys が無い", { scope: "project" }],
    ["空の categories", { scope: "project", project_keys: ["PROJ"], categories: [] }],
    ["other は選べない", { scope: "project", project_keys: ["PROJ"], categories: ["other"] }],
    [
      "積が空",
      { scope: "project", project_keys: ["PROJ"], categories: ["wiki"], activity_type_ids: [1] },
    ],
  ])("%s は invalidParams(argument_error 相当)で、Backlog を呼ばない", async (_label, args) => {
    const token = await login();
    const { calls } = mockOutboundFetch(fakeBacklog().handlers);
    const res = await stream(token, "backlog.activity", args);
    expect((await readRpc(res)).error?.code).toBe(-32602);
    expect(calls).toHaveLength(0);
  });

  it.each([
    [403, -32024],
    [404, -32023],
  ])("開始時の project の解決が %s なら、SSE を開く前にエラー(%s)を返す", async (status, code) => {
    const token = await login();
    const { s, handlers } = fakeBacklog();
    s.projectStatus = status;
    mockOutboundFetch(handlers);
    const res = await stream(token, "backlog.activity", ACTIVITY_ARGS);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect((await readRpc(res)).error?.code).toBe(code);
  });

  it("配信中の 403 は、購読全体を forbidden で終える(terminated)", async () => {
    const token = await login();
    const { s, handlers } = fakeBacklog();
    mockOutboundFetch(handlers);
    const sub = sse(await stream(token, "backlog.activity", ACTIVITY_ARGS));
    await sub.until(isActive);
    s.activityOverrides.push(() => jsonResponse({ errors: [{ message: "x" }] }, 403));
    const rest = await sub.rest();
    const terminated = rest.find(isTerminated);
    expect(terminated?.params.error.code).toBe(-32024);
    expect(sub.closed).toBe(true);
  });

  it("ID が降順でなければ、配らずに閉じる(terminated)", async () => {
    const token = await login();
    const { s, handlers } = fakeBacklog();
    s.activities.push(issueUpdated(100));
    mockOutboundFetch(handlers);
    const sub = sse(await stream(token, "backlog.activity", ACTIVITY_ARGS));
    await sub.until(isActive);
    s.activityOverrides.push(() =>
      jsonResponse([issueUpdated(103), issueUpdated(105), issueUpdated(104)]),
    );
    const rest = await sub.rest();
    expect(rest.filter(isEvent)).toHaveLength(0);
    expect(rest.find(isTerminated)?.params.error.code).toBe(-32026);
  });

  it("429 では stream を終わらせず、待ちの間は Backlog を呼ばずに、そのあと続きを届ける", async () => {
    const token = await login();
    const { s, handlers } = fakeBacklog();
    s.activities.push(issueUpdated(100));
    const { calls } = mockOutboundFetch(handlers);
    const sub = sse(await stream(token, "backlog.activity", ACTIVITY_ARGS));
    await sub.until(isActive);
    s.activityOverrides.push(() => jsonResponse({ errors: [{ message: "x" }] }, 429));
    // 429 を返した直後から待ち(間隔 100ms の 2 倍)の間は、check が回っても Backlog を呼ばない
    await vi.waitUntil(() => s.activityOverrides.length === 0, { timeout: 2_000, interval: 10 });
    const after429 = activitiesCalls(calls).length;
    await new Promise((r) => setTimeout(r, 120));
    expect(activitiesCalls(calls).length).toBe(after429);
    s.activities.push(issueUpdated(101));
    const got = await sub.until(isEvent);
    expect(got.find(isEvent)?.params.data.activity_id).toBe(101);
    expect(got.some(isTerminated)).toBe(false);
  });

  it("最大寿命で閉じる(terminated なしで切る。クライアントは cursor で再接続する)", async () => {
    const short = makeTarget({ checkIntervalMs: 100, maxLifetimeMs: 700 });
    const token = await login(short);
    mockOutboundFetch(fakeBacklog().handlers);
    const started = Date.now();
    const sub = sse(await stream(token, "backlog.activity", ACTIVITY_ARGS, { target: short }));
    const all = await sub.rest(5_000);
    const elapsed = Date.now() - started;
    expect(sub.closed).toBe(true);
    expect(all.some(isTerminated)).toBe(false);
    expect(elapsed).toBeGreaterThanOrEqual(600);
    expect(elapsed).toBeLessThan(3_000);
  });

  it("Backlog トークンの期限(ミリ秒)が最も早ければ、そこで閉じる。MCP トークンの期限(秒)で即座に閉じたりしない", async () => {
    const long = makeTarget({ checkIntervalMs: 100, maxLifetimeMs: 60_000 });
    const token = await login(long, {
      backlogToken: () =>
        jsonResponse({
          access_token: "backlog-at-1",
          refresh_token: "backlog-rt-1",
          token_type: "Bearer",
          expires_in: 3,
        }),
    });
    mockOutboundFetch(fakeBacklog().handlers);
    const started = Date.now();
    const sub = sse(await stream(token, "backlog.activity", ACTIVITY_ARGS, { target: long }));
    await sub.rest(8_000);
    const elapsed = Date.now() - started;
    expect(sub.closed).toBe(true);
    expect(elapsed).toBeGreaterThan(1_000);
    expect(elapsed).toBeLessThan(6_000);
  });
});

describe("E2E: backlog.activity の絞り込みと届く範囲", () => {
  const wikiCreated = (id: number): FakeActivity => ({
    id,
    type: 5,
    created: "2026-12-20T01:02:03Z",
    createdUser: { id: 7 },
    content: { id: 77, name: "SECRET WIKI NAME", content: "SECRET WIKI BODY" },
  });

  it("categories で絞ると activityTypeId[] を Backlog に渡し、Backlog が絞らずに返しても他の種類は配らない", async () => {
    const token = await login();
    const { s, handlers } = fakeBacklog();
    const { calls } = mockOutboundFetch(handlers);
    const args = { ...ACTIVITY_ARGS, categories: ["wiki"] };
    const sub = sse(await stream(token, "backlog.activity", args));
    await sub.until(isActive);
    s.activities.push(issueUpdated(101), wikiCreated(102));
    const got = await sub.until((m) => isEvent(m) && m.params.data.activity_id === 102);
    await new Promise((r) => setTimeout(r, 250));
    const events = got.filter(isEvent);
    expect(events.map((m) => m.params.data)).toEqual([
      {
        activity_id: 102,
        type: 5,
        type_name: "wiki_created",
        category: "wiki",
        project_key: "PROJ",
        created: "2026-12-20T01:02:03Z",
        created_user_id: 7,
        wiki_id: 77,
        url: "https://example.backlog.com/alias/wiki/77",
      },
    ]);
    const query = new URL(activitiesCalls(calls)[0]?.url ?? "").searchParams;
    expect(query.getAll("activityTypeId[]")).toEqual(["5", "6", "7"]);
  });

  it("絞り込みが無ければ、categories で選べない種類(type 17 など)も category other で届く", async () => {
    const token = await login();
    const { s, handlers } = fakeBacklog();
    mockOutboundFetch(handlers);
    const sub = sse(await stream(token, "backlog.activity", ACTIVITY_ARGS));
    await sub.until(isActive);
    s.activities.push({ id: 103, type: 17, created: "2026-12-20T01:02:03Z", content: {} });
    const got = await sub.until(isEvent);
    expect(got.find(isEvent)?.params.data).toMatchObject({ activity_id: 103, category: "other" });
  });

  it("push だけ: events/poll と events/subscribe は受け付けず、Backlog を呼ばない", async () => {
    const token = await login();
    const { calls } = mockOutboundFetch(fakeBacklog().handlers);
    for (const method of ["events/poll", "events/subscribe"] as const) {
      const res = await eventsRequest(
        token,
        method,
        { name: "backlog.notification", arguments: {} },
        { url: EVENTS_URL, fetch: FAST.fetch },
      );
      const rpc = await readRpc(res);
      expect(rpc.result).toBeUndefined();
      expect(rpc.error).toBeDefined();
    }
    expect(calls).toHaveLength(0);
  });
});

describe("E2E: 締め切り(MCP トークンの期限は秒)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("MCP トークンの期限(30 分)が最も早ければ、そこで閉じる", async () => {
    const long = makeTarget({ checkIntervalMs: 100, maxLifetimeMs: 3_600_000 });
    const token = await login(long, {
      backlogToken: () =>
        jsonResponse({
          access_token: "backlog-at-1",
          refresh_token: "backlog-rt-1",
          token_type: "Bearer",
          expires_in: 7_200,
        }),
    });
    // MCP トークン(30 分)の期限の 2 秒前まで時計を進める。Backlog(2 時間)と寿命(1 時間)より早い。
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 30 * 60_000 - 2_000 });
    mockOutboundFetch(fakeBacklog().handlers);
    const started = performance.now();
    const sub = sse(await stream(token, "backlog.notification", {}, { target: long }));
    const all = await sub.rest(8_000);
    const elapsed = performance.now() - started;
    expect(sub.closed).toBe(true);
    expect(all.some(isTerminated)).toBe(false);
    expect(elapsed).toBeLessThan(5_000);
  });
});

describe("E2E: Events の 401(開始時は HTTP 401 + WWW-Authenticate、stream の中は stale の印を書いてから閉じる)", () => {
  const grantRef = (token: string) => {
    const [userId, grantId] = token.split(":");
    return { userId: userId as string, grantId: grantId as string };
  };

  it("stale の印があれば、SSE を開く前に HTTP 401 にし、Backlog を呼ばない", async () => {
    const token = await login();
    const { userId, grantId } = grantRef(token);
    await env.OAUTH_KV.put(backlogStaleKey(userId, grantId), "1", { expirationTtl: 60 });
    const { calls } = mockOutboundFetch(fakeBacklog().handlers);
    const res = await stream(token, "backlog.activity", ACTIVITY_ARGS);
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
    expect(calls).toHaveLength(0);
  });

  it("Backlog トークンの保存期限が過ぎていれば、SSE を開く前に HTTP 401", async () => {
    const token = await login(FAST, {
      backlogToken: () =>
        jsonResponse({
          access_token: "backlog-at-1",
          refresh_token: "backlog-rt-1",
          token_type: "Bearer",
          expires_in: 1,
        }),
    });
    await new Promise((r) => setTimeout(r, 1_100));
    const { calls } = mockOutboundFetch(fakeBacklog().handlers);
    const res = await stream(token, "backlog.notification", {});
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toContain("resource_metadata=");
    expect(calls).toHaveLength(0);
  });

  it("開始時に Backlog が 401 を返したら、HTTP 401 にして stale の印を置く", async () => {
    const token = await login();
    const { s, handlers } = fakeBacklog();
    s.projectStatus = 401;
    mockOutboundFetch(handlers);
    const res = await stream(token, "backlog.activity", ACTIVITY_ARGS);
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
    const { userId, grantId } = grantRef(token);
    expect(await env.OAUTH_KV.get(backlogStaleKey(userId, grantId))).toBe("1");
  });

  it("stream の中で 401 が出たら、stale の印を書き終えてから閉じ、再接続は HTTP 401 になる", async () => {
    const token = await login();
    const { s, handlers } = fakeBacklog();
    mockOutboundFetch(handlers);
    const sub = sse(await stream(token, "backlog.activity", ACTIVITY_ARGS));
    await sub.until(isActive);
    s.activityOverrides.push(() => jsonResponse({ errors: [{ message: "x" }] }, 401));
    const rest = await sub.rest();
    expect(sub.closed).toBe(true);
    expect(rest.some(isEvent)).toBe(false);
    const { userId, grantId } = grantRef(token);
    expect(await env.OAUTH_KV.get(backlogStaleKey(userId, grantId))).toBe("1");
    const again = await stream(token, "backlog.activity", ACTIVITY_ARGS);
    expect(again.status).toBe(401);
  });
});

describe("E2E: backlog.notification の stream", () => {
  const notification = (id: number, extra: Record<string, unknown> = {}) => ({
    id,
    alreadyRead: false,
    reason: 2,
    resourceAlreadyRead: false,
    created: "2026-12-20T05:06:07Z",
    project: { id: 10, projectKey: "PROJ", name: "SECRET PROJECT" },
    issue: { id: 20, issueKey: "PROJ-12", summary: "SECRET", description: "SECRET DESCRIPTION" },
    comment: { id: 30, content: "SECRET COMMENT" },
    sender: { id: 5, name: "SECRET SENDER", mailAddress: "sender@example.com" },
    ...extra,
  });

  it("新しく追加された通知だけを、並びを仮定せず、最小の項目で届ける。既読化の API は呼ばない", async () => {
    const token = await login();
    const { s, handlers } = fakeBacklog();
    s.notifications.push(notification(10));
    const { calls } = mockOutboundFetch(handlers);
    const sub = sse(await stream(token, "backlog.notification", {}));
    const [active] = await sub.until(isActive);
    expect(typeof active.params.cursor).toBe("string");

    // 既知の 10 が先頭に動き、その後ろに新着が並んでも取りこぼさない
    s.notifications.splice(
      0,
      s.notifications.length,
      notification(10),
      notification(12),
      notification(11),
    );
    const got = await sub.until((m) => isEvent(m) && m.params.data.notification_id === 12);
    const events = got.filter(isEvent);
    expect(events.map((m) => m.params.data.notification_id)).toEqual([11, 12]);
    expect(events[0].params.data).toEqual({
      notification_id: 11,
      reason: 2,
      reason_name: "issue_commented",
      created: "2026-12-20T05:06:07Z",
      project_key: "PROJ",
      issue_key: "PROJ-12",
      comment_id: 30,
      sender_id: 5,
      url: "https://example.backlog.com/view/PROJ-12#comment-30",
    });
    expect(events[0].params.eventId).toMatch(
      /^example\.backlog\.com:notification:[0-9a-f]{32}:11$/,
    );
    expect(JSON.stringify(got)).not.toMatch(/SECRET|mailAddress/);
    expect(calls.every((c) => c.method === "GET")).toBe(true);
    expect(new Set(calls.map((c) => new URL(c.url).pathname))).toEqual(
      new Set(["/api/v2/notifications"]),
    );
  });

  it("引数は取らない(project_keys は invalidParams)", async () => {
    const token = await login();
    const { calls } = mockOutboundFetch(fakeBacklog().handlers);
    const res = await stream(token, "backlog.notification", { project_keys: ["PROJ"] });
    expect((await readRpc(res)).error?.code).toBe(-32602);
    expect(calls).toHaveLength(0);
  });

  it("取得の失敗が続いたら(5 回)、terminated なしで切る", async () => {
    const token = await login();
    const { handlers } = fakeBacklog();
    let failing = false;
    const { calls } = mockOutboundFetch({
      ...handlers,
      [`GET ${API}/notifications`]: (call: RecordedCall) =>
        failing
          ? jsonResponse({ errors: [{ message: "x" }] }, 503)
          : handlers[`GET ${API}/notifications`](call),
    });
    const sub = sse(await stream(token, "backlog.notification", {}));
    await sub.until(isActive);
    failing = true;
    const rest = await sub.rest();
    expect(sub.closed).toBe(true);
    expect(rest.some(isTerminated)).toBe(false);
    expect(rest.filter(isEventsError)).toHaveLength(4);
    expect(calls.filter((c) => c.url.startsWith(`${API}/notifications`))).toHaveLength(1 + 5);
  });

  it("取得の失敗(5xx)は位置を進めず error 通知を出し、次の間隔で再試行する", async () => {
    const token = await login();
    const { s, handlers } = fakeBacklog();
    let fail = 0;
    const flaky = {
      ...handlers,
      [`GET ${API}/notifications`]: (call: RecordedCall) =>
        fail-- > 0
          ? jsonResponse({ errors: [{ message: "x" }] }, 503)
          : handlers[`GET ${API}/notifications`](call),
    };
    mockOutboundFetch(flaky);
    const sub = sse(await stream(token, "backlog.notification", {}));
    await sub.until(isActive);
    fail = 1;
    s.notifications.push(notification(1));
    const got = await sub.until(isEvent);
    const error = got.find(isEventsError);
    expect(error).toBeDefined();
    expect(JSON.stringify(error)).not.toMatch(/HTTP 503|Backlog API error/);
    expect(got.filter(isEvent).map((m) => m.params.data.notification_id)).toEqual([1]);
  });
});

describe("E2E: 終わらせ方・予算・並び・ログ(PR #17 のレビュー)", () => {
  const note = (id: number) => ({
    id,
    reason: 2,
    created: "2026-12-20T05:06:07Z",
    project: { projectKey: "PROJ" },
    issue: { issueKey: "PROJ-1" },
    comment: { id: 3 },
    sender: { id: 5 },
  });
  const notificationCalls = (calls: RecordedCall[]) =>
    calls.filter((c) => c.url.startsWith(`${API}/notifications`));
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it("notification は order=desc を明示して取り、「今から」は 1 ページ読んで最大の ID で決める", async () => {
    const token = await login();
    const { s, handlers } = fakeBacklog();
    s.notifications.push(note(7));
    const { calls } = mockOutboundFetch(handlers);
    const sub = sse(await stream(token, "backlog.notification", {}));
    await sub.until(isActive);
    await sleep(250);
    const queries = notificationCalls(calls).map((c) => new URL(c.url).searchParams);
    expect(queries.length).toBeGreaterThan(1);
    for (const q of queries) expect(q.get("order")).toBe("desc");
    expect(queries[0]?.get("count")).toBe("100");
  });

  it("ページの中で通知 ID が降順でなければ次のページへ進まず、取れた分を配り、truncated で欠落のおそれを知らせる", async () => {
    const token = await login();
    const { s, handlers } = fakeBacklog();
    s.notifications.push(note(50));
    const { calls } = mockOutboundFetch(handlers);
    const sub = sse(await stream(token, "backlog.notification", {}));
    await sub.until(isActive);
    const before = notificationCalls(calls).length;
    // 満杯(100 件)で、並びが崩れたページ(先頭の 2 件が入れ替わっている)。その後ろにも古い通知がある。
    const ids = Array.from({ length: 100 }, (_, i) => 200 - i);
    [ids[0], ids[1]] = [ids[1] as number, ids[0] as number];
    s.notifications.splice(0, s.notifications.length, ...ids.map(note), ...[60, 55].map(note));
    const got = await sub.until((m) => isEvent(m) && m.params.data.notification_id === 200);
    const truncatedActive = got.find((m) => isActive(m) && m.params.truncated === true);
    expect(truncatedActive).toBeDefined();
    expect(got.filter(isEvent)).toHaveLength(100);
    // 並びの崩れたページの次(maxId)は読まない
    const scanCalls = notificationCalls(calls).slice(before);
    expect(scanCalls.some((c) => new URL(c.url).searchParams.has("maxId"))).toBe(false);
  });

  it("check は重ならない(前の check の取得が終わるまで次の check は始まらない)", async () => {
    const token = await login();
    const { handlers } = fakeBacklog();
    let inFlight = 0;
    let maxInFlight = 0;
    let done = 0;
    const { calls } = mockOutboundFetch({
      ...handlers,
      [`GET ${API}/notifications`]: async (call: RecordedCall) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await sleep(250);
        inFlight--;
        done++;
        return handlers[`GET ${API}/notifications`](call);
      },
    });
    const sub = sse(await stream(token, "backlog.notification", {}));
    await sub.until(isActive);
    await vi.waitUntil(() => done >= 4, { timeout: 4_000, interval: 20 });
    expect(maxInFlight).toBe(1);
    expect(notificationCalls(calls).length).toBeGreaterThanOrEqual(4);
  });

  it("締め切りで切ると SSE の本文が終わり、そのあと Backlog を呼ばない(タイマーが残らない)", async () => {
    const short = makeTarget({ checkIntervalMs: 100, maxLifetimeMs: 600 });
    const token = await login(short);
    const { calls } = mockOutboundFetch(fakeBacklog().handlers);
    const sub = sse(await stream(token, "backlog.notification", {}, { target: short }));
    await sub.rest(5_000);
    expect(sub.closed).toBe(true);
    const after = calls.length;
    await sleep(400);
    expect(calls.length).toBe(after);
  });

  it("各 fetch の前に締め切りを見る(check の途中で締め切りを過ぎたら、残りのページを呼ばない)", async () => {
    const lifetime = 700;
    const short = makeTarget({ checkIntervalMs: 100, maxLifetimeMs: lifetime });
    const token = await login(short);
    const { s, handlers } = fakeBacklog();
    s.notifications.push(note(1));
    const startedAt: number[] = [];
    let slow = false;
    mockOutboundFetch({
      ...handlers,
      [`GET ${API}/notifications`]: async (call: RecordedCall) => {
        startedAt.push(performance.now());
        if (slow) await sleep(400);
        return handlers[`GET ${API}/notifications`](call);
      },
    });
    const opened = performance.now();
    const sub = sse(await stream(token, "backlog.notification", {}, { target: short }));
    await sub.until(isActive);
    // 満杯のページが 3 枚続く(1 ページ 400ms)。2 枚目の途中で締め切りを過ぎる。
    s.notifications.splice(
      0,
      s.notifications.length,
      ...Array.from({ length: 300 }, (_, i) => note(1000 - i)),
    );
    slow = true;
    await sub.rest(5_000);
    await sleep(500);
    expect(sub.closed).toBe(true);
    for (const t of startedAt) expect(t - opened).toBeLessThan(lifetime + 100);
  });

  it("stream の中の 401 で切ると SSE の本文が終わり、そのあと Backlog を呼ばない", async () => {
    const token = await login();
    const { s, handlers } = fakeBacklog();
    const { calls } = mockOutboundFetch(handlers);
    const sub = sse(await stream(token, "backlog.activity", ACTIVITY_ARGS));
    await sub.until(isActive);
    s.activityOverrides.push(() => jsonResponse({ errors: [{ message: "x" }] }, 401));
    await sub.rest();
    expect(sub.closed).toBe(true);
    const after = calls.length;
    await sleep(400);
    expect(calls.length).toBe(after);
  });

  it("予算を使い切ったら terminated なしで切り、SSE の本文が終わり、それ以上 Backlog を呼ばない", async () => {
    const tight = makeTarget({ checkIntervalMs: 100, maxLifetimeMs: 5_000, callBudgetOverride: 3 });
    const token = await login(tight);
    const { calls } = mockOutboundFetch(fakeBacklog().handlers);
    const sub = sse(await stream(token, "backlog.notification", {}, { target: tight }));
    const all = await sub.rest(3_000);
    expect(sub.closed).toBe(true);
    expect(all.some(isTerminated)).toBe(false);
    expect(notificationCalls(calls)).toHaveLength(3);
    await sleep(400);
    expect(notificationCalls(calls)).toHaveLength(3);
  });

  it("クライアントが途中で切ったら(本文を cancel)、そのあと Backlog を呼ばない", async () => {
    const token = await login();
    const { calls } = mockOutboundFetch(fakeBacklog().handlers);
    const sub = sse(await stream(token, "backlog.notification", {}));
    await sub.until(isActive);
    await sleep(250);
    await sub.cancel();
    await sleep(50);
    const after = calls.length;
    await sleep(400);
    expect(calls.length).toBe(after);
  });

  it("429 は連続エラーに数えない(続いても stream を閉じない)。待ちのあいだ cursor を進めないので、その間の更新も届く", async () => {
    const quick = makeTarget({ checkIntervalMs: 50, maxLifetimeMs: 6_000 });
    const token = await login(quick);
    const { s, handlers } = fakeBacklog();
    s.activities.push(issueUpdated(100));
    mockOutboundFetch(handlers);
    const sub = sse(await stream(token, "backlog.activity", ACTIVITY_ARGS, { target: quick }));
    await sub.until(isActive);
    // 429 の間に起きた更新(101)
    s.activities.push(issueUpdated(101));
    for (let i = 0; i < 6; i++) {
      s.activityOverrides.push(() => jsonResponse({ errors: [{ message: "x" }] }, 429));
    }
    const got = await sub.until(isEvent, 5_000);
    expect(got.find(isEvent)?.params.data.activity_id).toBe(101);
    expect(s.activityOverrides).toHaveLength(0);
    expect(sub.closed).toBe(false);
    expect(got.some(isTerminated)).toBe(false);
  });

  it("events=true でも events/stream 以外の応答は有限で、読み切れる(tools/call・events/list)", async () => {
    const token = await login();
    mockOutboundFetch(fakeBacklog().handlers);
    const within = <T>(p: Promise<T>) =>
      Promise.race([
        p,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("2 秒で読み切れない")), 2_000),
        ),
      ]);
    const call = await modernRequest(
      token,
      "tools/call",
      { name: "logbutler_user_me", arguments: {} },
      { url: EVENTS_URL, fetch: FAST.fetch },
    );
    expect(await within(call.text())).toContain('"id\\":42');
    const list = await eventsRequest(
      token,
      "events/list",
      {},
      { url: EVENTS_URL, fetch: FAST.fetch },
    );
    expect(await within(list.text())).toContain("backlog.notification");
  });

  it("診断ログに値・トークン・cursor の中身を出さない", async () => {
    const logged: string[] = [];
    const capture = (...args: unknown[]) => {
      logged.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
    };
    const token = await login();
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation(capture);
    }
    const { s, handlers } = fakeBacklog();
    s.activities.push(issueUpdated(100));
    mockOutboundFetch(handlers);
    const sub = sse(await stream(token, "backlog.activity", ACTIVITY_ARGS));
    const [active] = await sub.until(isActive);
    s.activities.push(issueUpdated(101));
    await sub.until(isEvent);
    s.activityOverrides.push(() =>
      jsonResponse({ errors: [{ message: "SECRET BACKLOG MESSAGE" }] }, 503),
    );
    await sub.until(isEventsError);
    s.activityOverrides.push(() => jsonResponse({ errors: [{ message: "x" }] }, 401));
    await sub.rest();
    expect(logged.some((l) => l.includes("events_stream_start"))).toBe(true);
    expect(logged.some((l) => l.includes("events_check"))).toBe(true);
    const all = logged.join("\n");
    for (const secret of [
      token,
      "backlog-at-1",
      active.params.cursor as string,
      "SECRET",
      "secret@example.com",
      "PROJ",
      "example.backlog.com",
    ]) {
      expect(all).not.toContain(secret);
    }
  });
});

describe("E2E: 1 回の check が 100 件を超えて返したとき・別の利用者の cursor(cto 第 5 報)", () => {
  const note = (id: number) => ({
    id,
    reason: 2,
    created: "2026-12-20T05:06:07Z",
    project: { projectKey: "PROJ" },
    issue: { issueKey: "PROJ-1" },
    comment: { id: 3 },
    sender: { id: 5 },
  });
  const ids = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i);

  it("activity: 1 回の check で 250 件の新着が、欠けずに全件届く", async () => {
    const token = await login();
    const { s, handlers } = fakeBacklog();
    s.activities.push(issueUpdated(100));
    mockOutboundFetch(handlers);
    const sub = sse(await stream(token, "backlog.activity", ACTIVITY_ARGS));
    await sub.until(isActive);
    s.activities.push(...ids(101, 250).map(issueUpdated));
    const got = await sub.until((m) => isEvent(m) && m.params.data.activity_id === 350, 8_000);
    const delivered = got.filter(isEvent).map((m) => m.params.data.activity_id as number);
    expect(delivered).toEqual(ids(101, 250));
    expect(got.some((m) => isActive(m) && m.params.truncated === true)).toBe(false);
    expect(sub.closed).toBe(false);
  });

  it("notification: 1 回の check で 250 件の新着が、欠けずに全件届く", async () => {
    const token = await login();
    const { s, handlers } = fakeBacklog();
    s.notifications.push(note(100));
    mockOutboundFetch(handlers);
    const sub = sse(await stream(token, "backlog.notification", {}));
    await sub.until(isActive);
    s.notifications.splice(0, s.notifications.length, ...ids(100, 251).reverse().map(note));
    const got = await sub.until((m) => isEvent(m) && m.params.data.notification_id === 350, 8_000);
    const delivered = got.filter(isEvent).map((m) => m.params.data.notification_id as number);
    expect(delivered).toEqual(ids(101, 250));
    expect(got.some((m) => isActive(m) && m.params.truncated === true)).toBe(false);
    expect(sub.closed).toBe(false);
  });

  it("別の利用者の cursor は、Backlog を呼ぶ前に invalidParams(-32602)で拒否する", async () => {
    const alice = await login();
    mockOutboundFetch(fakeBacklog().handlers);
    const first = sse(await stream(alice, "backlog.notification", {}));
    const [active] = await first.until(isActive);
    await first.cancel();
    vi.restoreAllMocks();

    const bob = await login(FAST, { myself: { id: 43, userId: "bob", name: "Bob" } });
    const { calls } = mockOutboundFetch(fakeBacklog().handlers);
    const res = await stream(bob, "backlog.notification", {}, { cursor: active.params.cursor });
    expect(res.headers.get("content-type")).toContain("application/json");
    expect((await readRpc(res)).error?.code).toBe(-32602);
    expect(calls).toHaveLength(0);
  });
});

describe("E2E: backlog.activity の scope=space(段 3b)", () => {
  const inProject = (id: number) => ({
    ...issueUpdated(id),
    project: { id: 10, projectKey: "PROJ", name: "SECRET PROJECT NAME" },
  });
  const projectGroupAdded = (id: number) => ({
    id,
    type: 25,
    created: "2026-12-20T01:02:03Z",
    createdUser: { id: 7, name: "SECRET USER" },
    content: { name: "SECRET GROUP" },
    project: null,
  });
  const spaceCalls = (calls: RecordedCall[]) =>
    calls.filter((c) => c.url.startsWith(`${API}/space/activities`));

  it("events/list の description に、参加していないプロジェクトの内容が届くかは未検証と書く", async () => {
    const token = await login();
    mockOutboundFetch(fakeBacklog().handlers);
    const list = await eventsRequest(
      token,
      "events/list",
      {},
      { url: EVENTS_URL, fetch: FAST.fetch },
    );
    const text = await list.text();
    expect(text).toContain("scope");
    expect(text).toMatch(/not (been )?verified|unverified/i);
    // 参加していないプロジェクトのメタデータが届きうること(未検証)と、忙しいスペースでは truncated が常に付くこと
    expect(text).toContain("metadata of projects you have not joined");
    expect(text).toMatch(/project_key, issue_key, type, user IDs, wiki id, repository name, URL/);
    expect(text).toContain("truncated is set on every check");
    expect(text).toContain("not a full sync");
  });

  it("スペース全体の新着を desc で取り、プロジェクトのあるものは project の eventId、無いものは space の eventId で届ける", async () => {
    const token = await login();
    const { s, handlers } = fakeBacklog();
    s.spaceActivities.push(inProject(100));
    const { calls } = mockOutboundFetch(handlers);
    const sub = sse(await stream(token, "backlog.activity", { scope: "space" }));
    await sub.until(isActive);
    s.spaceActivities.push(inProject(101), projectGroupAdded(102));
    const got = await sub.until((m) => isEvent(m) && m.params.data.activity_id === 102);
    const events = got.filter(isEvent);
    expect(events.map((m) => m.params.eventId)).toEqual([
      "example.backlog.com:activity:10:101",
      "example.backlog.com:activity:space:102",
    ]);
    expect(events[0].params.data).toMatchObject({ project_key: "PROJ", issue_key: "PROJ-12" });
    expect(events[1].params.data).toEqual({
      activity_id: 102,
      type: 25,
      type_name: events[1].params.data.type_name,
      category: "project_member",
      created: "2026-12-20T01:02:03Z",
      created_user_id: 7,
    });
    expect(JSON.stringify(got)).not.toContain("SECRET");
    // プロジェクトの解決は無い。space の取得は order=desc
    expect(calls.some((c) => c.url.startsWith(`${API}/projects`))).toBe(false);
    for (const c of spaceCalls(calls))
      expect(new URL(c.url).searchParams.get("order")).toBe("desc");
  });

  it("categories で絞ると activityTypeId[] を渡し、外の種類は配らない", async () => {
    const token = await login();
    const { s, handlers } = fakeBacklog();
    const { calls } = mockOutboundFetch(handlers);
    const sub = sse(
      await stream(token, "backlog.activity", { scope: "space", categories: ["project_member"] }),
    );
    await sub.until(isActive);
    s.spaceActivities.push(inProject(201), projectGroupAdded(202));
    const got = await sub.until((m) => isEvent(m) && m.params.data.activity_id === 202);
    await new Promise((r) => setTimeout(r, 250));
    expect(got.filter(isEvent).map((m) => m.params.data.activity_id)).toEqual([202]);
    expect(
      new URL(spaceCalls(calls)[0]?.url ?? "").searchParams.getAll("activityTypeId[]"),
    ).toEqual(["15", "16", "25", "26"]);
  });

  it("project の cursor と space の cursor は互いに拒否する(Backlog を呼ばない)", async () => {
    const token = await login();
    const { s, handlers } = fakeBacklog();
    s.spaceActivities.push(inProject(1));
    mockOutboundFetch(handlers);
    const projectSub = sse(await stream(token, "backlog.activity", ACTIVITY_ARGS));
    const [projectActive] = await projectSub.until(isActive);
    await projectSub.cancel();
    const spaceSub = sse(await stream(token, "backlog.activity", { scope: "space" }));
    const [spaceActive] = await spaceSub.until(isActive);
    await spaceSub.cancel();
    vi.restoreAllMocks();

    const { calls } = mockOutboundFetch(handlers);
    const a = await stream(
      token,
      "backlog.activity",
      { scope: "space" },
      { cursor: projectActive.params.cursor },
    );
    expect((await readRpc(a)).error?.code).toBe(-32602);
    const b = await stream(token, "backlog.activity", ACTIVITY_ARGS, {
      cursor: spaceActive.params.cursor,
    });
    expect((await readRpc(b)).error?.code).toBe(-32602);
    expect(calls).toHaveLength(0);
  });

  it("space の cursor は位置のキーが 1 つで、決めた取得元のときだけ受け付ける(Backlog を呼ばない。Carbon の指摘 1)", async () => {
    const token = await login();
    const { s, handlers } = fakeBacklog();
    s.spaceActivities.push(inProject(1));
    mockOutboundFetch(handlers);
    const first = sse(await stream(token, "backlog.activity", { scope: "space" }));
    const [active] = await first.until(isActive);
    await first.cancel();
    vi.restoreAllMocks();
    const { calls } = mockOutboundFetch(handlers);
    const cursor = active.params.cursor as string;
    const json = JSON.parse(atob(cursor.replace(/-/g, "+").replace(/_/g, "/")));
    for (const p of [{ "space,x": 1 }, { space: 1, x: 1 }, { x: 1 }, { "10": 1 }]) {
      const forged = btoa(JSON.stringify({ ...json, p }))
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "");
      const res = await stream(token, "backlog.activity", { scope: "space" }, { cursor: forged });
      expect((await readRpc(res)).error?.code).toBe(-32602);
    }
    expect(calls).toHaveLength(0);
  });

  it("cursor を付けて再接続すると、位置より後ろを届ける", async () => {
    const token = await login();
    const { s, handlers } = fakeBacklog();
    s.spaceActivities.push(inProject(300));
    mockOutboundFetch(handlers);
    const first = sse(await stream(token, "backlog.activity", { scope: "space" }));
    const [active] = await first.until(isActive);
    await first.cancel();
    s.spaceActivities.push(inProject(301), projectGroupAdded(302));
    const second = sse(
      await stream(token, "backlog.activity", { scope: "space" }, { cursor: active.params.cursor }),
    );
    const got = await second.until((m) => isEvent(m) && m.params.data.activity_id === 302);
    expect(got.filter(isEvent).map((m) => m.params.data.activity_id)).toEqual([301, 302]);
  });

  it("429 では stream を終わらせず、待ちの間は Backlog を呼ばずに、そのあと続きを届ける", async () => {
    const token = await login();
    const { s, handlers } = fakeBacklog();
    s.spaceActivities.push(inProject(400));
    const { calls } = mockOutboundFetch(handlers);
    const sub = sse(await stream(token, "backlog.activity", { scope: "space" }));
    await sub.until(isActive);
    s.spaceOverrides.push(() => jsonResponse({ errors: [{ message: "x" }] }, 429));
    await vi.waitUntil(() => s.spaceOverrides.length === 0, { timeout: 2_000, interval: 10 });
    const after429 = spaceCalls(calls).length;
    await new Promise((r) => setTimeout(r, 120));
    expect(spaceCalls(calls).length).toBe(after429);
    s.spaceActivities.push(inProject(401));
    const got = await sub.until(isEvent);
    expect(got.find(isEvent)?.params.data.activity_id).toBe(401);
    expect(got.some(isTerminated)).toBe(false);
  });

  it("忙しいスペース: 1 回の check で読み切れない新着は truncated を付け、新しい側だけを届ける(古い側は後からも届かない)", async () => {
    const token = await login();
    const { s, handlers } = fakeBacklog();
    s.spaceActivities.push(inProject(1000));
    mockOutboundFetch(handlers);
    const sub = sse(await stream(token, "backlog.activity", { scope: "space" }));
    await sub.until(isActive);
    // 3 ページ(100 件ずつ)では読み切れない 400 件
    s.spaceActivities.push(...Array.from({ length: 400 }, (_, i) => inProject(1001 + i)));
    // SDK は truncated の active を、その check の event より先に送る。新しい側の最後(1400)まで読む
    const first = await sub.until((m) => isEvent(m) && m.params.data.activity_id === 1400);
    expect(first.some((m) => isActive(m) && m.params.truncated === true)).toBe(true);
    const delivered = first.filter(isEvent).map((m) => m.params.data.activity_id as number);
    expect(delivered).toContain(1400);
    expect(delivered).not.toContain(1001);
    expect(delivered.length).toBeLessThan(400);
    s.spaceActivities.push(inProject(1401));
    const later = await sub.until((m) => isEvent(m) && m.params.data.activity_id === 1401);
    // 全件の同期ではなく最近のイベントの観測: 読み残した古い側は次の check でも配らない
    expect(later.filter(isEvent).map((m) => m.params.data.activity_id)).toEqual([1401]);
    expect(later.some(isTerminated)).toBe(false);
  });

  it("project があるはずの種類で project が欠けたものは配らず、truncated を付けて件数だけを記録する", async () => {
    const logged: string[] = [];
    const capture = (...args: unknown[]) => {
      logged.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
    };
    const token = await login();
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation(capture);
    }
    const { s, handlers } = fakeBacklog();
    mockOutboundFetch(handlers);
    const sub = sse(await stream(token, "backlog.activity", { scope: "space" }));
    await sub.until(isActive);
    s.spaceActivities.push(inProject(501), issueUpdated(502), projectGroupAdded(503));
    const got = await sub.until((m) => isEvent(m) && m.params.data.activity_id === 503);
    expect(got.some((m) => isActive(m) && m.params.truncated === true)).toBe(true);
    expect(got.filter(isEvent).map((m) => m.params.eventId)).toEqual([
      "example.backlog.com:activity:10:501",
      "example.backlog.com:activity:space:503",
    ]);
    const check = logged.find((l) => l.includes("invalid_project"));
    expect(check).toBeDefined();
    expect(check).toContain('"invalid_project":1');
    expect(check).toContain('"truncated":true');
    expect(logged.join("\n")).not.toContain("SECRET");
  });

  it("開始時の 403 は SSE を開く前に forbidden(-32024)", async () => {
    const token = await login();
    const { s, handlers } = fakeBacklog();
    s.spaceStatus = 403;
    mockOutboundFetch(handlers);
    const res = await stream(token, "backlog.activity", { scope: "space" });
    expect(res.headers.get("content-type")).toContain("application/json");
    expect((await readRpc(res)).error?.code).toBe(-32024);
  });
});

describe("E2E: 複数プロジェクトの位置と cursor の位置のキー(Carbon の指摘 1・6)", () => {
  const TWO = { scope: "project", project_keys: ["PROJ", "PROJ2"] };
  const projectCalls = (calls: RecordedCall[]) =>
    calls.filter((c) => /\/projects\/1[01]\/activities/.test(c.url));

  /** cursor の位置(p)だけを書き換える(署名なしの cursor。束縛はそのまま)。 */
  const withPositions = (cursor: string, p: unknown) => {
    const json = JSON.parse(atob(cursor.replace(/-/g, "+").replace(/_/g, "/")));
    return btoa(JSON.stringify({ ...json, p }))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
  };

  it("2 つのプロジェクトの位置がそれぞれ進み、片方の取得が失敗した check では位置を進めず、次の check で両方を 1 回ずつ届ける", async () => {
    const token = await login();
    const { s, handlers } = fakeBacklog();
    s.activities.push(issueUpdated(100));
    s.activities2.push(issueUpdated(500));
    mockOutboundFetch(handlers);
    const sub = sse(await stream(token, "backlog.activity", TWO));
    await sub.until(isActive);
    s.activities.push(issueUpdated(101));
    s.activities2.push(issueUpdated(501));
    const first = await sub.until((m) => isEvent(m) && m.params.data.activity_id === 501);
    expect(first.filter(isEvent).map((m) => m.params.eventId)).toEqual([
      "example.backlog.com:activity:10:101",
      "example.backlog.com:activity:11:501",
    ]);
    // PROJ は取れて PROJ2 が 503 の check は、どちらの位置も進めない(PROJ の 102 もこの check では配らない)
    s.activities.push(issueUpdated(102));
    s.activities2.push(issueUpdated(502));
    s.activity2Overrides.push(() => jsonResponse({ errors: [{ message: "x" }] }, 503));
    const failed = await sub.until(isEventsError);
    expect(failed.filter(isEvent)).toHaveLength(0);
    const next = await sub.until((m) => isEvent(m) && m.params.data.activity_id === 502);
    expect(next.filter(isEvent).map((m) => m.params.data.activity_id)).toEqual([102, 502]);
    expect(next.some(isTerminated)).toBe(false);
  });

  it.each([
    ["カンマ入りの 1 つのキー", { "10,11": 100 }],
    ["キーが足りない", { "10": 100 }],
    ["キーが多い", { "10": 100, "11": 100, "12": 100 }],
    ["数字でないキー", { "10": 100, toString: 100 }],
  ])(
    "位置のキーが購読と合わない cursor(%s)は、Backlog を呼ぶ前に invalidParams",
    async (_label, p) => {
      const token = await login();
      const { s, handlers } = fakeBacklog();
      s.activities.push(issueUpdated(100));
      mockOutboundFetch(handlers);
      const first = sse(await stream(token, "backlog.activity", TWO));
      const [active] = await first.until(isActive);
      await first.cancel();
      vi.restoreAllMocks();

      const { calls } = mockOutboundFetch(handlers);
      const res = await stream(token, "backlog.activity", TWO, {
        cursor: withPositions(active.params.cursor as string, p),
      });
      expect(res.headers.get("content-type")).toContain("application/json");
      expect((await readRpc(res)).error?.code).toBe(-32602);
      expect(calls).toHaveLength(0);
      expect(projectCalls(calls)).toHaveLength(0);
    },
  );

  it("notification の cursor は位置のキーが 1 つで、決めた取得元のときだけ受け付ける", async () => {
    const token = await login();
    const { handlers } = fakeBacklog();
    mockOutboundFetch(handlers);
    const first = sse(await stream(token, "backlog.notification", {}));
    const [active] = await first.until(isActive);
    await first.cancel();
    vi.restoreAllMocks();
    const { calls } = mockOutboundFetch(handlers);
    const key = Object.keys(
      JSON.parse(atob((active.params.cursor as string).replace(/-/g, "+").replace(/_/g, "/"))).p,
    )[0] as string;
    for (const p of [{ [`${key},x`]: 1 }, { [key]: 1, x: 1 }, { x: 1 }]) {
      const res = await stream(
        token,
        "backlog.notification",
        {},
        {
          cursor: withPositions(active.params.cursor as string, p),
        },
      );
      expect((await readRpc(res)).error?.code).toBe(-32602);
    }
    expect(calls).toHaveLength(0);
  });

  it("開始時に失敗した stream の終了理由は start_failed(client_closed にしない)", async () => {
    const logged: string[] = [];
    const capture = (...args: unknown[]) => {
      logged.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
    };
    const token = await login();
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation(capture);
    }
    const { s, handlers } = fakeBacklog();
    s.activityOverrides.push(() => jsonResponse({ errors: [{ message: "x" }] }, 503));
    mockOutboundFetch(handlers);
    const res = await stream(token, "backlog.activity", ACTIVITY_ARGS);
    expect(res.headers.get("content-type")).toContain("application/json");
    await readRpc(res);
    await vi.waitUntil(() => logged.some((l) => l.includes("events_stream_end")), {
      timeout: 2_000,
      interval: 10,
    });
    const end = logged.find((l) => l.includes("events_stream_end")) as string;
    expect(end).toContain('"reason":"start_failed"');
  });
});

describe("E2E: check の途中の切断と、プロジェクトの解決の照合(verifier の指摘)", () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const note = (id: number) => ({ id, reason: 2, created: "2026-12-20T05:06:07Z" });
  const TWO = { scope: "project", project_keys: ["PROJ", "PROJ2"] };

  /** arm したあとの最初の 1 回を、release するまで返さない(取得の応答待ちの状態を作る)。 */
  function holdable(handler: (call: RecordedCall) => Response) {
    const gate = { armed: false, held: false, released: false };
    return {
      gate,
      handler: async (call: RecordedCall) => {
        if (gate.armed) {
          gate.armed = false;
          gate.held = true;
          while (!gate.released) await sleep(10);
        }
        return handler(call);
      },
    };
  }

  function captureLogs(): string[] {
    const logged: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logged.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
    });
    return logged;
  }

  /** 応答待ちの間に切断し、応答を返したあとに Backlog を呼ばないことを確かめる。 */
  async function cancelWhileHeld(
    sub: SseSession,
    gate: ReturnType<typeof holdable>["gate"],
    calls: RecordedCall[],
    logged: string[],
  ) {
    await vi.waitUntil(() => gate.held, { timeout: 3_000, interval: 10 });
    await sub.cancel();
    await vi.waitUntil(() => logged.some((l) => l.includes("events_stream_end")), {
      timeout: 2_000,
      interval: 10,
    });
    const after = calls.length;
    const loggedAfter = logged.length;
    gate.released = true;
    await sleep(400);
    expect(calls.length - after).toBe(0);
    // 中断は Backlog の障害として数えない(check のログを失敗として出さない)
    expect(logged.slice(loggedAfter).filter((l) => l.includes("error_name"))).toEqual([]);
  }

  it("activity(2 プロジェクト): 1 ページ目の応答待ちで cancel したら、次のページも次のプロジェクトも呼ばない", async () => {
    const token = await login();
    const { s, handlers } = fakeBacklog();
    const held = holdable(handlers[`GET ${API}/projects/10/activities`]);
    const { calls } = mockOutboundFetch({
      ...handlers,
      [`GET ${API}/projects/10/activities`]: held.handler,
    });
    const logged = captureLogs();
    const sub = sse(await stream(token, "backlog.activity", TWO));
    await sub.until(isActive);
    // 満杯のページになり、1 ページ目のあとに続きと PROJ2 がある
    s.activities.push(...Array.from({ length: 150 }, (_, i) => issueUpdated(101 + i)));
    held.gate.armed = true;
    await cancelWhileHeld(sub, held.gate, calls, logged);
  });

  it("notification: 1 ページ目の応答待ちで cancel したら、次のページを呼ばない", async () => {
    const token = await login();
    const { s, handlers } = fakeBacklog();
    const held = holdable(handlers[`GET ${API}/notifications`]);
    const { calls } = mockOutboundFetch({
      ...handlers,
      [`GET ${API}/notifications`]: held.handler,
    });
    const logged = captureLogs();
    const sub = sse(await stream(token, "backlog.notification", {}));
    await sub.until(isActive);
    s.notifications.push(...Array.from({ length: 300 }, (_, i) => note(1000 - i)));
    held.gate.armed = true;
    await cancelWhileHeld(sub, held.gate, calls, logged);
  });

  it("scope=space: 1 ページ目の応答待ちで cancel したら、次のページを呼ばない", async () => {
    const token = await login();
    const { s, handlers } = fakeBacklog();
    const held = holdable(handlers[`GET ${API}/space/activities`]);
    const { calls } = mockOutboundFetch({
      ...handlers,
      [`GET ${API}/space/activities`]: held.handler,
    });
    const logged = captureLogs();
    const sub = sse(await stream(token, "backlog.activity", { scope: "space" }));
    await sub.until(isActive);
    s.spaceActivities.push(
      ...Array.from({ length: 150 }, (_, i) => ({
        ...issueUpdated(101 + i),
        project: { id: 10, projectKey: "PROJ" },
      })),
    );
    held.gate.armed = true;
    await cancelWhileHeld(sub, held.gate, calls, logged);
  });

  it("応答の projectKey が要求したキーと違えば argument_error(数字だけのキーが ID と解釈される場合など)。そのあと呼ばない", async () => {
    const token = await login();
    const { handlers } = fakeBacklog();
    const { calls } = mockOutboundFetch({
      ...handlers,
      // GET /projects/2026 が ID として解釈され、別のプロジェクトが返る
      [`GET ${API}/projects/2026`]: () =>
        jsonResponse({ id: 2026, projectKey: "OTHER", name: "SECRET OTHER PROJECT" }),
      [`GET ${API}/projects/2026/activities`]: () => jsonResponse([]),
    });
    const res = await stream(token, "backlog.activity", {
      scope: "project",
      project_keys: ["2026"],
    });
    // 開いてしまった場合も stream を残さない
    if (res.headers.get("content-type")?.includes("text/event-stream")) sse(res);
    expect(res.headers.get("content-type")).toContain("application/json");
    const body = await readRpc(res);
    expect(body.error?.code).toBe(-32602);
    expect(JSON.stringify(body)).toContain("argument_error");
    expect(JSON.stringify(body)).not.toMatch(/OTHER|SECRET/);
    expect(calls).toHaveLength(1);
  });
});
