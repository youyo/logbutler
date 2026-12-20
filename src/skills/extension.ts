/**
 * スキルを MCP の Skills extension(SEP-2640。`@modelcontextprotocol/server/ext/skills`)で配る(ADR 0023)。
 *
 * SDK の `SkillCatalog`(`SkillsExtension.load`)は使わない。その source は必ず `readDirectory` と `listResources` を
 * 持ち、`directoryRead` の広告と resources/list への掲載が付いてくるため(決裁で出さないと決めたもの)。代わりに
 * `list` / `get` / `read` だけの SkillSource を自前で作り、entry(digest・size)は SDK の `skillEntry` で作る。
 *
 * 要求ごとに McpServer を作るので(ADR 0002)、その要求で公開されるツールの名前を受け取って、配るスキルを閉じ込める。
 * Workers にファイルシステムは無いので、本文は TS のモジュールに置いた固定の文字列(src/skills/docs/)。
 */
import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import {
  type Skill,
  type SkillSource,
  SkillsExtension,
  type SkillWarning,
  skillEntry,
} from "@modelcontextprotocol/server/ext/skills";
import { type SelectedSkill, SKILL_DOCS, selectSkills } from "./index";

/**
 * skills/list・skills/get・スキルのファイルの cacheHint(2026-07-28)。本文はデプロイでしか変わらないので 1 時間。
 * 出し分けは接続 URL で決まるため、共有のキャッシュには載せない(private)。
 */
export const SKILLS_CACHE_HINT = { ttlMs: 3_600_000, cacheScope: "private" } as const;

const KNOWN_SKILLS = new Set(SKILL_DOCS.map((d) => d.name));

/**
 * SDK の警告のログ。path にはクライアントが送った URI が入りうるので、path と message はそのまま出さない。
 * 既知のスキル名に当たるときだけ、その名前を添える。
 */
export function logSkillsWarning(warning: SkillWarning): void {
  const name = /^skill:\/\/([a-z0-9-]+)\//.exec(warning.path)?.[1];
  console.warn(
    JSON.stringify({
      event: "skills_warning",
      ...(name !== undefined && KNOWN_SKILLS.has(name) ? { skill: name } : {}),
    }),
  );
}

/** 本文(SKILL.md の全文)ごとの entry。digest の計算を要求のたびに繰り返さない。構成の数だけ増えるので上限で捨てる。 */
const ENTRY_CACHE_LIMIT = 64;
const entryCache = new Map<string, Promise<Skill>>();

/**
 * key ごとに Promise をキャッシュする。上限に達したら全部捨てる。失敗した Promise は残さない(次の要求で作り直す)。
 * 上限での全消し → 同じキーの再登録 → 古い Promise の失敗、の順で新しいエントリーを消さないよう、
 * 消すのは「いまのエントリーが自分のとき」だけ。
 */
export function cachedEntry(
  cache: Map<string, Promise<Skill>>,
  key: string,
  create: () => Promise<Skill>,
  limit: number = ENTRY_CACHE_LIMIT,
): Promise<Skill> {
  const cached = cache.get(key);
  if (cached) return cached;
  if (cache.size >= limit) cache.clear();
  const created = create();
  created.catch(() => {
    if (cache.get(key) === created) cache.delete(key);
  });
  cache.set(key, created);
  return created;
}

function entryOf(selected: SelectedSkill): Promise<Skill> {
  return cachedEntry(entryCache, selected.markdown, () =>
    skillEntry(selected.doc.name, { "SKILL.md": selected.markdown }),
  );
}

const skillMdUri = (name: string) => `skill://${name}/SKILL.md`;

/** URI の表記ゆれ(ホストの大文字など)を resources/read と同じ正規形にそろえる。解釈できなければそのまま。 */
function normalizeUri(uri: string): string {
  try {
    return new URL(uri).href;
  } catch {
    return uri;
  }
}

/** その要求で公開されるツールの名前から、配るスキルだけを持つ Skills extension を作る。 */
export function createSkillsExtension(exposedTools: ReadonlySet<string>): SkillsExtension {
  const selected = selectSkills(exposedTools);
  const byUri = new Map(selected.map((s) => [normalizeUri(skillMdUri(s.doc.name)), s]));

  const source: SkillSource = {
    async list(params) {
      // 4 本だけでページを分けないので、cursor は発行しない。渡されたら不正な引数。
      if (params.cursor !== undefined) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Invalid cursor");
      }
      return { skills: await Promise.all(selected.map(entryOf)) };
    },
    async get(uri) {
      const s = byUri.get(normalizeUri(uri));
      return s ? entryOf(s) : undefined;
    },
    async read(uri) {
      const s = byUri.get(normalizeUri(uri));
      return s ? { text: s.markdown, mimeType: "text/markdown" } : undefined;
    },
  };

  return new SkillsExtension({
    source,
    strict: true,
    cacheHint: SKILLS_CACHE_HINT,
    onWarning: logSkillsWarning,
  });
}
