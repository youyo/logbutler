import { describe, expect, it } from "vitest";
import { ALL_TOOLS } from "../../src/mcp/tools";

/**
 * 公開ツール名の規約(ADR 0020)。
 *
 * 上限 40 文字は、Cloudflare MCP server portals の docs(alias は 1〜40 文字)に根拠がある唯一の数字。
 * https://developers.cloudflare.com/cloudflare-one/access-controls/ai-controls/mcp-portals/
 */
const MAX_TOOL_NAME_LENGTH = 40;

/** Portal の alias の形式。alias なしでもそのまま通るように、ツール名もこの形にそろえる(自分たちの規約)。 */
const TOOL_NAME_PATTERN = /^[a-zA-Z0-9]+([_-][a-zA-Z0-9]+)*$/;

const TOOL_NAME_PREFIX = "logbutler_";

describe("公開ツール名の規約(ADR 0020)", () => {
  it("ALL_TOOLS が空でない(検査が空振りしない)", () => {
    expect(ALL_TOOLS.length).toBeGreaterThan(0);
  });

  it(`すべてのツール名が ${MAX_TOOL_NAME_LENGTH} 文字以内`, () => {
    const violations = ALL_TOOLS.filter((t) => t.name.length > MAX_TOOL_NAME_LENGTH).map(
      (t) => `${t.name} (${t.name.length} 文字 > ${MAX_TOOL_NAME_LENGTH})`,
    );
    expect(violations, `上限を超えるツール名: ${violations.join(", ")}`).toEqual([]);
  });

  it(`すべてのツール名が ${TOOL_NAME_PATTERN} に合う`, () => {
    const violations = ALL_TOOLS.filter((t) => !TOOL_NAME_PATTERN.test(t.name)).map((t) => t.name);
    expect(violations, `形式に合わないツール名: ${violations.join(", ")}`).toEqual([]);
  });

  it(`すべてのツール名が ${TOOL_NAME_PREFIX} で始まる`, () => {
    const violations = ALL_TOOLS.filter((t) => !t.name.startsWith(TOOL_NAME_PREFIX)).map(
      (t) => t.name,
    );
    expect(violations, `接頭辞が違うツール名: ${violations.join(", ")}`).toEqual([]);
  });

  it("ツール名が重複しない", () => {
    const names = ALL_TOOLS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
  });
});
