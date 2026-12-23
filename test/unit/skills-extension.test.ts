/**
 * スキルの配信(MCP の Skills extension。ADR 0023)を McpServer の単位で確かめる。
 * - skills が無効なら capability も resources も出さない(既定)
 * - 有効なら extensions に io.modelcontextprotocol/skills、resources は listChanged: false だけ
 * - SkillCatalog の readDirectory と listResources にあたるものを出さない(directoryRead なし、resources/list は空)
 * - skills/list・skills/get・resources/read は、その要求で公開されるツールで出し分けた結果だけを返す
 * - digest は配る本文そのものの sha256
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseToolConfig } from "../../src/mcp/registry";
import { createMcpServer, type McpServerDeps } from "../../src/mcp/server";
import { ALL_TOOLS } from "../../src/mcp/tools";
import { cachedEntry, logSkillsWarning, SKILLS_CACHE_HINT } from "../../src/skills/extension";
import { fakeClient, rpcTo } from "../helpers/mcp";

afterEach(() => vi.restoreAllMocks());

const SKILLS_ID = "io.modelcontextprotocol/skills";

const server =
  (extra: Partial<McpServerDeps> = {}) =>
  () =>
    createMcpServer({ getClient: () => fakeClient(), onBacklogUnauthorized: () => {}, ...extra });

const withQuery = (query: string) => ({
  toolConfig: parseToolConfig(new URLSearchParams(query), ALL_TOOLS),
});

interface SkillEntry {
  uri: string;
  frontmatter: { name: string; description: string };
  resources: { uri: string; digest: string; size: number }[];
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return `sha256:${[...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

describe("capabilities", () => {
  it("skills を指定しなければ resources も extensions も広告しない(既定)", () => {
    const caps = server()().server.getCapabilities();
    expect(caps.resources).toBeUndefined();
    expect((caps as { extensions?: unknown }).extensions).toBeUndefined();
    expect(caps.tools).toEqual({ listChanged: false });
  });

  it("skills: false でも同じ", () => {
    const caps = server({ skills: false })().server.getCapabilities();
    expect(caps.resources).toBeUndefined();
    expect((caps as { extensions?: unknown }).extensions).toBeUndefined();
  });

  it("skills: true なら extensions に skills({}。directoryRead なし)、resources は { listChanged: false } だけ", () => {
    const caps = server({ skills: true })().server.getCapabilities();
    expect((caps as { extensions?: Record<string, unknown> }).extensions).toEqual({
      [SKILLS_ID]: {},
    });
    expect(caps.resources).toEqual({ listChanged: false });
    expect(caps.tools).toEqual({ listChanged: false });
  });

  it("キャッシュの ttlMs は正の整数、cacheScope は private", () => {
    expect(Number.isSafeInteger(SKILLS_CACHE_HINT.ttlMs)).toBe(true);
    expect(SKILLS_CACHE_HINT.ttlMs).toBeGreaterThan(0);
    expect(SKILLS_CACHE_HINT.cacheScope).toBe("private");
  });
});

describe("skills/list・skills/get・resources/read", () => {
  it("skills/list は 4 本を返し、各ファイルの digest と size は resources/read の本文と一致する", async () => {
    const make = server({ skills: true });
    const list = await rpcTo(make, "skills/list");
    const skills = (list.result as { skills?: SkillEntry[] } | undefined)?.skills ?? [];
    expect(skills.map((s) => s.uri)).toEqual([
      "skill://guide/SKILL.md",
      "skill://my-work/SKILL.md",
      "skill://issue-investigate/SKILL.md",
      "skill://issue-create/SKILL.md",
    ]);
    for (const skill of skills) {
      expect(skill.resources).toHaveLength(1);
      const [file] = skill.resources;
      const read = await rpcTo(make, "resources/read", { uri: file?.uri });
      const contents = (read.result as { contents?: { text?: string; mimeType?: string }[] })
        ?.contents;
      const text = contents?.[0]?.text ?? "";
      expect(text.startsWith(`---\nname: ${skill.frontmatter.name}\n`)).toBe(true);
      expect(file?.digest).toBe(await sha256(text));
      expect(file?.size).toBe(new TextEncoder().encode(text).byteLength);
    }
  });

  it("skills/get は SKILL.md の URI で 1 本を返す", async () => {
    const rpc = await rpcTo(server({ skills: true }), "skills/get", {
      uri: "skill://my-work/SKILL.md",
    });
    const skill = (rpc.result as { skill?: SkillEntry } | undefined)?.skill;
    expect(skill?.frontmatter.name).toBe("my-work");
  });

  it.each(["SKILL://guide/SKILL.md", "skill://guide/./SKILL.md"])(
    "URI の表記ゆれ %s でも、skills/get と resources/read は同じ(正規形の)スキルを返す",
    async (uri) => {
      const make = server({ skills: true });
      const get = await rpcTo(make, "skills/get", { uri });
      const read = await rpcTo(make, "resources/read", { uri });
      const skill = (get.result as { skill?: SkillEntry } | undefined)?.skill;
      expect(skill?.frontmatter.name).toBe("guide");
      const text = (read.result as { contents?: { text?: string }[] })?.contents?.[0]?.text ?? "";
      expect(text.startsWith("---\nname: guide\n")).toBe(true);
    },
  );

  it("スキル名の大文字(skill://GUIDE/SKILL.md)は、skills/get も resources/read も同じく見つからない(-32602)", async () => {
    const make = server({ skills: true });
    const get = await rpcTo(make, "skills/get", { uri: "skill://GUIDE/SKILL.md" });
    const read = await rpcTo(make, "resources/read", { uri: "skill://GUIDE/SKILL.md" });
    expect(get.error?.code).toBe(-32602);
    expect(read.error?.code).toBe(-32602);
  });

  it("read_only=true では issue-create を list・get・read のどれでも返さない(URI を知っていても読めない)", async () => {
    const make = server({ skills: true, ...withQuery("read_only=true") });
    const list = await rpcTo(make, "skills/list");
    const uris = ((list.result as { skills?: SkillEntry[] })?.skills ?? []).map((s) => s.uri);
    expect(uris).not.toContain("skill://issue-create/SKILL.md");

    const get = await rpcTo(make, "skills/get", { uri: "skill://issue-create/SKILL.md" });
    expect(get.error?.code).toBe(-32602);
    expect(get.result).toBeUndefined();

    const read = await rpcTo(make, "resources/read", { uri: "skill://issue-create/SKILL.md" });
    expect(read.error).toBeDefined();
    expect(read.result).toBeUndefined();
  });

  it("resources/list は空(listResources を出さない)", async () => {
    const rpc = await rpcTo(server({ skills: true }), "resources/list");
    expect((rpc.result as { resources?: unknown[] })?.resources).toEqual([]);
  });

  it("resources/directory/read は提供しない(readDirectory を出さない)", async () => {
    const rpc = await rpcTo(server({ skills: true }), "resources/directory/read", {
      uri: "skill://guide/",
    });
    expect(rpc.error?.code).toBe(-32601);
  });

  it("skills/list に cursor を渡すと -32602(ページを分けないので cursor は発行しない)", async () => {
    const rpc = await rpcTo(server({ skills: true }), "skills/list", { cursor: "abc" });
    expect(rpc.error?.code).toBe(-32602);
  });

  it("skills が無効なら skills/list は -32601", async () => {
    const rpc = await rpcTo(server(), "skills/list");
    expect(rpc.error?.code).toBe(-32601);
  });
});

describe("警告のログ(値を出さない)", () => {
  it("event と、既知のスキル名だけを出す。path と message の中身は出さない", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    logSkillsWarning({ path: "skill://guide/SKILL.md", message: "secret-ish detail xyz" });
    logSkillsWarning({ path: "skill://attacker-chosen/x?token=abc", message: "token=abc" });
    expect(warn.mock.calls.map((c) => JSON.parse(String(c[0])))).toEqual([
      { event: "skills_warning", skill: "guide" },
      { event: "skills_warning" },
    ]);
  });
});

describe("entry のキャッシュ(cachedEntry)", () => {
  type Entry = Parameters<typeof cachedEntry>[0] extends Map<string, Promise<infer T>> ? T : never;
  const entry = (name: string) => ({ name }) as unknown as Entry;
  const deferred = () => {
    let reject!: (e: Error) => void;
    const promise = new Promise<Entry>((_, rej) => {
      reject = rej;
    });
    return { promise, reject };
  };

  it("成功した Promise は同じキーで再利用する", async () => {
    const cache = new Map<string, Promise<Entry>>();
    const create = vi.fn(async () => entry("a"));
    const first = cachedEntry(cache, "a", create, 4);
    const second = cachedEntry(cache, "a", create, 4);
    expect(second).toBe(first);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("失敗した Promise は消して、次の要求で作り直す", async () => {
    const cache = new Map<string, Promise<Entry>>();
    const failing = deferred();
    const p = cachedEntry(cache, "a", () => failing.promise, 4);
    failing.reject(new Error("boom"));
    await expect(p).rejects.toThrow("boom");
    expect(cache.has("a")).toBe(false);
    const again = cachedEntry(cache, "a", async () => entry("a"), 4);
    await expect(again).resolves.toEqual(entry("a"));
  });

  it("上限での全消しのあと同じキーが再登録されたとき、古い Promise の失敗で新しいエントリーを消さない", async () => {
    const cache = new Map<string, Promise<Entry>>();
    const old = deferred();
    const oldP = cachedEntry(cache, "a", () => old.promise, 1);
    // 上限(1)に達しているので、別のキーの登録で全消しされる。
    cachedEntry(cache, "b", async () => entry("b"), 1);
    // 同じキーが再登録される(新しい Promise)。
    const fresh = cachedEntry(cache, "a", async () => entry("a2"), 1);
    expect(fresh).not.toBe(oldP);
    // 古い Promise が失敗しても、新しいエントリーは残る。
    old.reject(new Error("late failure"));
    await expect(oldP).rejects.toThrow("late failure");
    await Promise.resolve();
    expect(cache.get("a")).toBe(fresh);
  });
});
