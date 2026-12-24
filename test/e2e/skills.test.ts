/**
 * スキルの配信(MCP の Skills extension。ADR 0023)を Worker 全体への HTTP で確かめる。
 * - 既定は有効。`/mcp?skills=false` なら capability も resources も出さない
 * - 不正値・綴り違い・重複は 400(toolsets / read_only と同じ invalid_query)
 * - skills=true でも subscriptions/listen が待ち続けない(resources の listChanged / subscribe を広告しない)
 * - 出し分けは、その要求で公開されるツール(toolsets・read_only・UPLOAD_BUCKET)で決まる
 * - 構成の違う 2 つの Worker で、公開ツールの差を除いて同じ文書を返し、どちらの環境の値も出さない
 * Backlog には通信しない(ログインのあとは呼ばれない)。
 */
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import { mockOutboundFetch } from "../helpers/mock-fetch";
import {
  DEFAULT_TARGET,
  type FlowTarget,
  MCP_URL,
  MODERN_VERSION,
  mcpRequest,
  readRpc,
  runAuthorizationFlow,
  setupMocks,
  type TokenSet,
} from "../helpers/oauth-flow";

afterEach(() => vi.restoreAllMocks());

const SKILLS_ID = "io.modelcontextprotocol/skills";
const UNAVAILABLE_HEADING = "## この接続で使えないツール";
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

/** 構成 B: 公開 URL・Backlog のスペース・利用者・トークンを変え、UPLOAD_BUCKET の binding も外した Worker。 */
const B = {
  origin: "https://sentinel-worker-s4k.example.net",
  spaceHost: "sentinel-space-m2q.backlog.jp",
  backlogToken: "backlog-at-sentinel-skl-17",
  backlogRefresh: "backlog-rt-sentinel-skl-29",
  myself: {
    id: 717_171,
    userId: "sentinel-user-sk9",
    name: "Sentinel Skill Person",
    mailAddress: "sentinel-skill@sentinel-corp.example",
  },
};
const envB = (() => {
  const { UPLOAD_BUCKET: _omit, ...rest } = env as unknown as Env;
  return { ...rest, PUBLIC_BASE_URL: B.origin, BACKLOG_SPACE_HOST: B.spaceHost } as Env;
})();
const targetB: FlowTarget = {
  origin: B.origin,
  fetch: (url, init = {}) =>
    worker.fetch(new Request(url, { redirect: "manual", ...init }), envB, ctx),
};

async function login(
  target: FlowTarget = DEFAULT_TARGET,
  mocks: Parameters<typeof setupMocks>[0] = {},
) {
  await setupMocks(mocks);
  const flow = await runAuthorizationFlow(target);
  expect(flow.tokenResponse.status).toBe(200);
  const { access_token } = (await flow.tokenResponse.json()) as TokenSet;
  vi.restoreAllMocks();
  return access_token;
}
const loginB = () =>
  login(targetB, {
    backlogHost: `https://${B.spaceHost}`,
    myself: B.myself,
    backlogToken: () =>
      Response.json({
        access_token: B.backlogToken,
        refresh_token: B.backlogRefresh,
        token_type: "Bearer",
        expires_in: 3600,
      }),
  });

/** 2026-07-28 レーンの要求(任意の Worker・クエリ)。resources/read は Mcp-Name に URI を入れる。 */
function modern(
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  opts: { query?: string; target?: FlowTarget } = {},
): Promise<Response> {
  const target = opts.target ?? DEFAULT_TARGET;
  const nameHeader: Record<string, string> =
    method === "resources/read" && typeof params.uri === "string" ? { "Mcp-Name": params.uri } : {};
  return target.fetch(`${target.origin}/mcp${opts.query ?? ""}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": MODERN_VERSION,
      "Mcp-Method": method,
      ...nameHeader,
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": MODERN_VERSION,
          "io.modelcontextprotocol/clientInfo": { name: "logbutler-e2e", version: "0.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
}

interface Rpc {
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}
const rpcOf = async (res: Response) => (await readRpc(res)) as unknown as Rpc;

interface SkillEntry {
  uri: string;
  frontmatter: { name: string; description: string };
  resources: { uri: string; digest: string; size: number }[];
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return `sha256:${[...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

async function listSkills(token: string, query: string, target?: FlowTarget) {
  const res = await modern(token, "skills/list", {}, { query, ...(target ? { target } : {}) });
  expect(res.status).toBe(200);
  const rpc = await rpcOf(res);
  expect(rpc.error).toBeUndefined();
  return rpc.result as { skills: SkillEntry[]; ttlMs?: number; cacheScope?: string };
}

async function readSkill(token: string, uri: string, query: string, target?: FlowTarget) {
  const res = await modern(
    token,
    "resources/read",
    { uri },
    { query, ...(target ? { target } : {}) },
  );
  expect(res.status).toBe(200);
  const rpc = await rpcOf(res);
  return {
    rpc,
    text: (rpc.result as { contents?: { text?: string }[] } | undefined)?.contents?.[0]?.text,
  };
}

const withinFiveSeconds = async <T>(p: Promise<T>): Promise<T> => {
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
};

describe("E2E: スキルの URL クエリ(既定は有効。skills=false で無効)", () => {
  it("skills=false なら server/discover と initialize に resources も skills の拡張も出ず、skills/list は -32601", async () => {
    const token = await login();
    // Events も既定で有効なので、extensions が 1 つも無いことを見るために両方を外す。
    const query = "?skills=false&events=false";
    const discover = await rpcOf(await modern(token, "server/discover", {}, { query }));
    const caps = (discover.result as { capabilities: Record<string, unknown> }).capabilities;
    expect(caps.resources).toBeUndefined();
    expect(caps.extensions).toBeUndefined();

    const init = await rpcOf(
      await mcpRequest(
        token,
        "initialize",
        {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "legacy-e2e", version: "0.0.0" },
        },
        `${MCP_URL}${query}`,
      ),
    );
    const legacyCaps = (init.result as { capabilities: Record<string, unknown> }).capabilities;
    expect(legacyCaps.resources).toBeUndefined();
    expect(legacyCaps.extensions).toBeUndefined();

    const list = await rpcOf(await modern(token, "skills/list", {}, { query }));
    expect(list.error?.code).toBe(-32601);
  });

  it("skills=false も無効", async () => {
    const token = await login();
    const list = await rpcOf(await modern(token, "skills/list", {}, { query: "?skills=false" }));
    expect(list.error?.code).toBe(-32601);
  });

  it.each(["?skills=yes", "?skills=1", "?skill=true", "?Skills=true", "?skills=true&skills=true"])(
    "%s は 400 invalid_query で、Backlog は呼ばれない",
    async (query) => {
      const token = await login();
      const { calls } = mockOutboundFetch({});
      const res = await modern(token, "tools/list", {}, { query });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string; error_description: string };
      expect(body.error).toBe("invalid_query");
      expect(body.error_description.length).toBeGreaterThan(0);
      expect(calls).toEqual([]);
    },
  );
});

describe("E2E: skills=true", () => {
  it("server/discover と initialize で skills の拡張を広告し、resources は listChanged: false だけ。tools/list は変わらない", async () => {
    const token = await login();
    // extensions を丸ごと比べるため、既定で有効な Events は外す。
    const query = "?skills=true&events=false";
    const discover = await rpcOf(await modern(token, "server/discover", {}, { query }));
    const caps = (discover.result as { capabilities: Record<string, unknown> }).capabilities;
    expect(caps.extensions).toEqual({ [SKILLS_ID]: {} });
    expect(caps.resources).toEqual({ listChanged: false });
    expect(caps.tools).toEqual({ listChanged: false });

    const init = await rpcOf(
      await mcpRequest(
        token,
        "initialize",
        {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "legacy-e2e", version: "0.0.0" },
        },
        `${MCP_URL}${query}`,
      ),
    );
    const legacyCaps = (init.result as { capabilities: Record<string, unknown> }).capabilities;
    expect((legacyCaps.resources as { listChanged?: boolean }).listChanged).toBe(false);
    expect((legacyCaps.resources as { subscribe?: boolean }).subscribe).not.toBe(true);

    const tools = await rpcOf(await modern(token, "tools/list", {}, { query }));
    expect((tools.result as { tools: unknown[] }).tools).toHaveLength(89);
  });

  it("skills/list は 4 本と正の ttlMs を返し、resources/read の本文の sha256 が digest と一致する。Backlog は呼ばれない", async () => {
    const token = await login();
    const { calls } = mockOutboundFetch({});
    const list = await listSkills(token, "?skills=true");
    expect(list.skills.map((s) => s.frontmatter.name)).toEqual([
      "guide",
      "my-work",
      "issue-investigate",
      "issue-create",
    ]);
    expect(list.ttlMs).toBeGreaterThan(0);
    expect(list.cacheScope).toBe("private");
    for (const skill of list.skills) {
      const file = skill.resources[0];
      expect(file?.uri).toBe(skill.uri);
      const { rpc, text } = await readSkill(token, skill.uri, "?skills=true");
      expect(text).toBeDefined();
      expect(file?.digest).toBe(await sha256(text ?? ""));
      expect(text).not.toContain(UNAVAILABLE_HEADING);
      // スキルのファイルの resources/read にも同じ cacheHint が付く(2026-07-28)
      expect((rpc.result as { ttlMs?: number }).ttlMs).toBe(list.ttlMs);
      expect((rpc.result as { cacheScope?: string }).cacheScope).toBe("private");
    }

    const get = await rpcOf(
      await modern(
        token,
        "skills/get",
        { uri: "skill://guide/SKILL.md" },
        { query: "?skills=true" },
      ),
    );
    expect((get.result as { skill: SkillEntry }).skill.frontmatter.name).toBe("guide");
    expect((get.result as { ttlMs?: number }).ttlMs).toBeGreaterThan(0);
    expect(calls).toEqual([]);
  });

  it("resources/list は空で、resources/directory/read は提供しない", async () => {
    const token = await login();
    const list = await rpcOf(await modern(token, "resources/list", {}, { query: "?skills=true" }));
    expect((list.result as { resources: unknown[] }).resources).toEqual([]);
    const dir = await rpcOf(
      await modern(
        token,
        "resources/directory/read",
        { uri: "skill://guide/" },
        { query: "?skills=true" },
      ),
    );
    expect(dir.error).toBeDefined();
    expect(dir.result).toBeUndefined();
  });

  it("read_only=true では issue-create を配らず、URI を指定しても読めない", async () => {
    const token = await login();
    const query = "?skills=true&read_only=true";
    const list = await listSkills(token, query);
    expect(list.skills.map((s) => s.frontmatter.name)).toEqual([
      "guide",
      "my-work",
      "issue-investigate",
    ]);
    const { rpc, text } = await readSkill(token, "skill://issue-create/SKILL.md", query);
    expect(text).toBeUndefined();
    expect(rpc.error).toBeDefined();
  });

  it("toolsets=issue では必須が欠ける my-work と issue-create を配らず、guide に使えないツールの節が付く", async () => {
    const token = await login();
    const query = "?skills=true&toolsets=issue";
    const list = await listSkills(token, query);
    expect(list.skills.map((s) => s.frontmatter.name)).toEqual(["guide", "issue-investigate"]);
    const { text } = await readSkill(token, "skill://guide/SKILL.md", query);
    expect(text).toContain(UNAVAILABLE_HEADING);
    expect(text?.slice(text.indexOf(UNAVAILABLE_HEADING))).toContain("`logbutler_project_list`");
  });
});

describe("E2E: skills=true でも subscriptions/listen が待ち続けない", () => {
  it("resources の変更・購読を含む全種類の filter でも 5 秒以内に返り、受け付ける種類は空", async () => {
    const token = await login();
    const { calls } = mockOutboundFetch({});
    const text = await withinFiveSeconds(
      modern(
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
        { query: "?skills=true" },
      ).then(async (res) => {
        expect(res.status).toBe(200);
        return res.text();
      }),
    );
    expect(text).toContain('"method":"notifications/subscriptions/acknowledged"');
    expect(text).toContain('"notifications":{}');
    expect(text).toContain('"id":1,"result":{"resultType":"complete"');
    expect(calls).toEqual([]);
  });
});

describe("E2E: 構成の違う 2 つの Worker", () => {
  it("公開ツールの差(UPLOAD_BUCKET が無い B では prepare)を除いて同じ文書で、どちらの環境の値も出ない", async () => {
    const tokenA = await login();
    const tokenB = await loginB();
    const { calls } = mockOutboundFetch({});

    const listA = await listSkills(tokenA, "?skills=true");
    const listB = await listSkills(tokenB, "?skills=true", targetB);
    expect(listB.skills.map((s) => s.uri)).toEqual(listA.skills.map((s) => s.uri));
    expect(listB.skills.map((s) => s.frontmatter)).toEqual(listA.skills.map((s) => s.frontmatter));

    const sentinels = [
      "logbutler.test",
      "example.backlog.com",
      "alice",
      "backlog-at-1",
      tokenA,
      "sentinel",
      B.origin,
      B.spaceHost,
      B.backlogToken,
      String(B.myself.id),
      B.myself.userId,
      B.myself.mailAddress,
      tokenB,
    ];

    for (const skill of listA.skills) {
      const a = (await readSkill(tokenA, skill.uri, "?skills=true")).text ?? "";
      const b = (await readSkill(tokenB, skill.uri, "?skills=true", targetB)).text ?? "";
      const all = `${JSON.stringify(listA)}${JSON.stringify(listB)}${a}${b}`;
      for (const s of sentinels) expect(all, s).not.toContain(s);

      if (skill.frontmatter.name === "issue-create") {
        expect(a).not.toContain(UNAVAILABLE_HEADING);
        const section = b.slice(b.indexOf(UNAVAILABLE_HEADING));
        expect(section.match(/`logbutler_[a-z0-9_]+`/g)).toEqual([
          "`logbutler_issue_attachment_prepare`",
        ]);
        expect(b.slice(0, b.indexOf(UNAVAILABLE_HEADING)).trimEnd()).toBe(a.trimEnd());
      } else {
        expect(b).toBe(a);
      }
    }
    expect(calls).toEqual([]);
  });
});
