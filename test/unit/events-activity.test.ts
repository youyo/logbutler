import { describe, expect, it } from "vitest";
import {
  ACTIVITY_CATEGORIES,
  activityCategory,
  EventArgumentError,
  normalizeActivityArgs,
  OFFICIAL_ACTIVITY_TYPE_IDS,
  PROJECT_KEY_PATTERN,
} from "../../src/events/activity-filter";
import {
  activityPayloadSchema,
  activityProject,
  PROJECTLESS_ACTIVITY_TYPES,
  spaceActivityEvents,
  toActivityEvent,
} from "../../src/events/activity-payload";

const HOST = "example.backlog.com";

describe("activity のカテゴリ表(ADR 0022。公式の 1〜26・34〜51)", () => {
  it("選べるカテゴリは 9 種で、other は選べない", () => {
    expect([...ACTIVITY_CATEGORIES]).toEqual([
      "issue",
      "wiki",
      "file",
      "git",
      "pull_request",
      "project_member",
      "milestone",
      "document",
      "status",
    ]);
  });

  it("公式の type の一覧(27〜33 は欠番)", () => {
    const expected = [
      ...Array.from({ length: 26 }, (_, i) => i + 1),
      ...Array.from({ length: 18 }, (_, i) => i + 34),
    ];
    expect([...OFFICIAL_ACTIVITY_TYPE_IDS]).toEqual(expected);
  });

  it("type → カテゴリ(全件を固定する)", () => {
    const table = Object.fromEntries(
      OFFICIAL_ACTIVITY_TYPE_IDS.map((t) => [t, activityCategory(t)]),
    );
    expect(table).toEqual({
      1: "issue",
      2: "issue",
      3: "issue",
      4: "issue",
      5: "wiki",
      6: "wiki",
      7: "wiki",
      8: "file",
      9: "file",
      10: "file",
      11: "git",
      12: "git",
      13: "git",
      14: "issue",
      15: "project_member",
      16: "project_member",
      17: "other",
      18: "pull_request",
      19: "pull_request",
      20: "pull_request",
      21: "pull_request",
      22: "milestone",
      23: "milestone",
      24: "milestone",
      25: "project_member",
      26: "project_member",
      34: "status",
      35: "issue",
      36: "document",
      37: "document",
      38: "document",
      39: "document",
      40: "document",
      41: "document",
      42: "document",
      43: "document",
      44: "document",
      45: "document",
      46: "document",
      47: "issue",
      48: "document",
      49: "document",
      50: "issue",
      51: "issue",
    });
  });

  it("未知の type は other", () => {
    expect(activityCategory(30)).toBe("other");
    expect(activityCategory(99)).toBe("other");
  });
});

describe("normalizeActivityArgs(arguments の検証と正規化)", () => {
  it("project_keys を大文字にし、重複を除き、並べる。絞り込みなしなら type_ids は null", () => {
    expect(
      normalizeActivityArgs({ scope: "project", project_keys: ["proj", "ABC", "PROJ"] }),
    ).toEqual({
      scope: "project",
      project_keys: ["ABC", "PROJ"],
      categories: null,
      activity_type_ids: null,
      type_ids: null,
    });
  });

  it("categories と activity_type_ids は AND(積)", () => {
    const n = normalizeActivityArgs({
      scope: "project",
      project_keys: ["P"],
      categories: ["wiki", "issue"],
      activity_type_ids: [3, 5, 8],
    });
    expect(n.categories).toEqual(["issue", "wiki"]);
    expect(n.activity_type_ids).toEqual([3, 5, 8]);
    expect(n.type_ids).toEqual([3, 5]);
  });

  it("categories だけなら、そのカテゴリの type 全部", () => {
    const n = normalizeActivityArgs({ scope: "project", project_keys: ["P"], categories: ["git"] });
    expect(n.type_ids).toEqual([11, 12, 13]);
  });

  it("activity_type_ids だけなら、その type(17 も選べる)", () => {
    const n = normalizeActivityArgs({
      scope: "project",
      project_keys: ["P"],
      activity_type_ids: [17, 2, 2],
    });
    expect(n.type_ids).toEqual([2, 17]);
  });

  it.each([
    ["project_keys が空", { project_keys: [] }],
    ["project_keys が 6 個", { project_keys: ["A", "B", "C", "D", "E", "F"] }],
    ["project_keys の形が不正", { project_keys: ["a/b"] }],
    ["categories が空", { project_keys: ["P"], categories: [] }],
    ["activity_type_ids が空", { project_keys: ["P"], activity_type_ids: [] }],
    ["未知の type", { project_keys: ["P"], activity_type_ids: [30] }],
    ["積が空", { project_keys: ["P"], categories: ["wiki"], activity_type_ids: [1] }],
  ])("%s は argument_error", (_label, args) => {
    expect(() => normalizeActivityArgs({ scope: "project", ...args } as never)).toThrow(
      EventArgumentError,
    );
  });

  it("scope=space は project_keys を取らない。絞り込みは project と同じ(段 3b)", () => {
    expect(normalizeActivityArgs({ scope: "space" })).toEqual({
      scope: "space",
      project_keys: null,
      categories: null,
      activity_type_ids: null,
      type_ids: null,
    });
    expect(normalizeActivityArgs({ scope: "space", categories: ["wiki"] }).type_ids).toEqual([
      5, 6, 7,
    ]);
  });

  it.each([
    ["space に project_keys", { scope: "space", project_keys: ["P"] }],
    ["space に空の project_keys", { scope: "space", project_keys: [] }],
    ["project に project_keys が無い", { scope: "project" }],
    ["未知の scope", { scope: "all" }],
  ])("%s は argument_error", (_label, args) => {
    expect(() => normalizeActivityArgs(args as never)).toThrow(EventArgumentError);
  });
});

describe("scope=space のアクティビティ(プロジェクトは各アクティビティの project から取る)", () => {
  it("activityProject: project の id と projectKey を検証して取り出す。無い・不正なら undefined", () => {
    expect(
      activityProject({ id: 1, type: 2, project: { id: 10, projectKey: "PROJ", name: "SECRET" } }),
    ).toEqual({
      id: 10,
      key: "PROJ",
    });
    expect(activityProject({ id: 1, type: 25 })).toBeUndefined();
    expect(activityProject({ id: 1, type: 2, project: null })).toBeUndefined();
    expect(
      activityProject({ id: 1, type: 2, project: { id: 10, projectKey: "bad/key" } }),
    ).toBeUndefined();
    expect(
      activityProject({ id: 1, type: 2, project: { id: -1, projectKey: "PROJ" } }),
    ).toBeUndefined();
  });

  it("プロジェクトのあるものは eventId が <space>:activity:<project id>:<id>(scope=project と同じ)", () => {
    const ev = toActivityEvent(
      { id: 500, type: 2, content: { key_id: 3 } },
      { id: 10, key: "PROJ" },
      HOST,
    );
    expect(ev.eventId).toBe(`${HOST}:activity:10:500`);
  });

  it("プロジェクトを持たないもの(type 25 のプロジェクトグループなど)は eventId が <space>:activity:space:<id>、project_key と url を省く", () => {
    const ev = toActivityEvent(
      {
        id: 501,
        type: 25,
        created: "2026-12-20T01:02:03Z",
        createdUser: { id: 7 },
        content: { name: "SECRET GROUP" },
      },
      undefined,
      HOST,
    );
    expect(ev.eventId).toBe(`${HOST}:activity:space:501`);
    expect(ev.data).toEqual({
      activity_id: 501,
      type: 25,
      type_name: ev.data.type_name,
      category: "project_member",
      created: "2026-12-20T01:02:03Z",
      created_user_id: 7,
    });
    expect(activityPayloadSchema.safeParse(ev.data).success).toBe(true);
    expect(JSON.stringify(ev)).not.toContain("SECRET");
  });

  it("プロジェクトが無いと、課題のアクティビティでも issue_key を組み立てない", () => {
    const ev = toActivityEvent({ id: 502, type: 2, content: { key_id: 3 } }, undefined, HOST);
    expect(ev.data.issue_key).toBeUndefined();
    expect(ev.data.url).toBeUndefined();
  });
});

describe("scope=space の項目の振り分け(PR #18 のレビュー)", () => {
  const proj = { id: 10, projectKey: "PROJ", name: "SECRET" };

  it("プロジェクトを持たない正当な種類は表で決める(プロジェクトグループ 25・26 だけ)", () => {
    expect([...PROJECTLESS_ACTIVITY_TYPES].sort((a, b) => a - b)).toEqual([25, 26]);
  });

  it("project があるはずの種類で project が欠けている・壊れているときは配らず、件数を invalid_project に数える", () => {
    const result = spaceActivityEvents(
      [
        { id: 600, type: 2, content: { key_id: 1 }, project: proj },
        { id: 601, type: 2, content: { key_id: 2 } },
        { id: 602, type: 3, content: { key_id: 3 }, project: null },
        { id: 603, type: 5, content: { id: 9 }, project: { id: 10, projectKey: "bad/key" } },
        { id: 604, type: 12, project: { id: "10", projectKey: "PROJ" } },
      ],
      null,
      HOST,
    );
    expect(result.events.map((e) => e.eventId)).toEqual([`${HOST}:activity:10:600`]);
    expect(result.invalidProject).toBe(4);
  });

  it("プロジェクトを持たない種類で project が無いものは <space>:activity:space:<id> で配る", () => {
    const result = spaceActivityEvents(
      [
        { id: 610, type: 25 },
        { id: 611, type: 26, project: null },
      ],
      null,
      HOST,
    );
    expect(result.events.map((e) => e.eventId)).toEqual([
      `${HOST}:activity:space:610`,
      `${HOST}:activity:space:611`,
    ]);
    expect(result.invalidProject).toBe(0);
  });

  it("プロジェクトを持たない種類でも、project が付いていて正しければプロジェクトの eventId、壊れていれば配らない", () => {
    const result = spaceActivityEvents(
      [
        { id: 620, type: 25, project: proj },
        { id: 621, type: 25, project: { id: -1, projectKey: "PROJ" } },
      ],
      null,
      HOST,
    );
    expect(result.events.map((e) => e.eventId)).toEqual([`${HOST}:activity:10:620`]);
    expect(result.invalidProject).toBe(1);
  });

  it("種類の絞り込みで外れたものは数えない(invalid_project は配る対象の中の件数)", () => {
    const result = spaceActivityEvents(
      [
        { id: 630, type: 2 },
        { id: 631, type: 3, project: proj },
      ],
      new Set([3]),
      HOST,
    );
    expect(result.events.map((e) => e.eventId)).toEqual([`${HOST}:activity:10:631`]);
    expect(result.invalidProject).toBe(0);
  });

  it("数字・_ で始まるプロジェクトキー(2026_DEV)のアクティビティも配り、invalid_project に数えない(Carbon の指摘 2)", () => {
    const result = spaceActivityEvents(
      [
        { id: 650, type: 2, content: { key_id: 4 }, project: { id: 12, projectKey: "2026_DEV" } },
        { id: 651, type: 5, content: { id: 9 }, project: { id: 13, projectKey: "_SANDBOX" } },
      ],
      null,
      HOST,
    );
    expect(result.events.map((e) => e.eventId)).toEqual([
      `${HOST}:activity:12:650`,
      `${HOST}:activity:13:651`,
    ]);
    expect(result.events[0]?.data).toMatchObject({
      project_key: "2026_DEV",
      issue_key: "2026_DEV-4",
    });
    expect(result.invalidProject).toBe(0);
  });

  it("同じアクティビティを scope=project と scope=space で取ったとき、eventId と payload が一致する", () => {
    const activity = {
      id: 640,
      type: 2,
      created: "2026-12-20T01:02:03Z",
      createdUser: { id: 7 },
      content: { key_id: 3 },
      project: proj,
    };
    // scope=project は project_keys の解決結果(id と key)を渡す(extension.ts の activityCheck)。
    const viaProject = toActivityEvent(activity, { id: 10, key: "PROJ" }, HOST);
    const viaSpace = spaceActivityEvents([activity], null, HOST).events;
    expect(viaSpace).toEqual([viaProject]);
    expect(viaProject.eventId).toBe(`${HOST}:activity:10:640`);
  });
});

describe("プロジェクトキーの形(Carbon の指摘 2。先頭の制限は無く、文字の許可リストは保つ)", () => {
  it.each(["PROJ", "2026_DEV", "01_OPS", "_SANDBOX", "A", "9"])("%s は通る", (key) => {
    expect(PROJECT_KEY_PATTERN.test(key)).toBe(true);
    expect(normalizeActivityArgs({ scope: "project", project_keys: [key] }).project_keys).toEqual([
      key,
    ]);
  });

  it.each([
    "",
    "PR/OJ",
    "PROJ?x",
    "PROJ#1",
    "PR.OJ",
    "..",
    "PROJ%2F",
    "PROJ-1",
    "PR OJ",
    "proj",
    "ＰＲＯＪ",
  ])("%j は許可リストの外なので通らない(URL と eventId にエスケープなしで入るため)", (key) => {
    expect(PROJECT_KEY_PATTERN.test(key)).toBe(false);
  });

  it.each(["PR/OJ", "PROJ?x", "PROJ#1", "PR.OJ", "PROJ%2F", "PROJ-1"])(
    "%j の project_keys は argument_error",
    (key) => {
      expect(() => normalizeActivityArgs({ scope: "project", project_keys: [key] })).toThrow(
        EventArgumentError,
      );
    },
  );

  it("数字で始まるキーでも、課題の URL と eventId を組み立てる", () => {
    const ev = toActivityEvent(
      { id: 700, type: 2, content: { key_id: 3 } },
      { id: 12, key: "2026_DEV" },
      HOST,
    );
    expect(ev.eventId).toBe(`${HOST}:activity:12:700`);
    expect(ev.data).toMatchObject({
      project_key: "2026_DEV",
      issue_key: "2026_DEV-3",
      url: `https://${HOST}/view/2026_DEV-3`,
    });
  });
});

describe("toActivityEvent(payload の許可リスト)", () => {
  const project = { id: 10, key: "PROJ" };
  const base = {
    created: "2026-12-20T01:02:03Z",
    createdUser: { id: 7, name: "Secret Name", mailAddress: "x@example.com" },
    project: { id: 10, projectKey: "PROJ", name: "Secret Project" },
  };

  it("課題の更新: issue_key と課題の URL。件名・コメント・名前・生の content は出さない", () => {
    const ev = toActivityEvent(
      {
        ...base,
        id: 555,
        type: 2,
        content: {
          id: 1,
          key_id: 12,
          summary: "SECRET SUMMARY",
          description: "SECRET DESC",
          comment: { id: 9, content: "SECRET COMMENT" },
          changes: [{ field: "status", new_value: "x", old_value: "y" }],
        },
      },
      project,
      HOST,
    );
    expect(ev).toEqual({
      eventId: "example.backlog.com:activity:10:555",
      timestamp: "2026-12-20T01:02:03.000Z",
      data: {
        activity_id: 555,
        type: 2,
        type_name: "issue_updated",
        category: "issue",
        project_key: "PROJ",
        created: "2026-12-20T01:02:03Z",
        created_user_id: 7,
        issue_key: "PROJ-12",
        url: "https://example.backlog.com/view/PROJ-12",
      },
    });
    expect(JSON.stringify(ev)).not.toMatch(/SECRET|Secret|mailAddress/);
  });

  it("Wiki: wiki_id と Wiki の URL", () => {
    const ev = toActivityEvent(
      { ...base, id: 1, type: 6, content: { id: 77, name: "SECRET PAGE", content: "SECRET" } },
      project,
      HOST,
    );
    expect(ev.data).toMatchObject({
      category: "wiki",
      wiki_id: 77,
      url: "https://example.backlog.com/alias/wiki/77",
    });
    expect(JSON.stringify(ev)).not.toContain("SECRET");
  });

  it("Git の push: repository_name とリポジトリの URL", () => {
    const ev = toActivityEvent(
      {
        ...base,
        id: 2,
        type: 12,
        content: { repository: { id: 3, name: "app-repo" }, revisions: [{ comment: "SECRET" }] },
      },
      project,
      HOST,
    );
    expect(ev.data).toMatchObject({
      category: "git",
      repository_name: "app-repo",
      url: "https://example.backlog.com/git/PROJ/app-repo",
    });
    expect(JSON.stringify(ev)).not.toContain("SECRET");
  });

  it("PR: repository_name・pull_request_number と PR の URL", () => {
    const ev = toActivityEvent(
      {
        ...base,
        id: 3,
        type: 18,
        content: { repository: { name: "app-repo" }, number: 4, summary: "SECRET" },
      },
      project,
      HOST,
    );
    expect(ev.data).toMatchObject({
      category: "pull_request",
      repository_name: "app-repo",
      pull_request_number: 4,
      url: "https://example.backlog.com/git/PROJ/app-repo/pullRequests/4",
    });
  });

  it("形の検証に通らない値は出さず、プロジェクトの URL にする(リポジトリ名の注入・負の ID)", () => {
    const ev = toActivityEvent(
      {
        ...base,
        id: 4,
        type: 12,
        content: { repository: { name: "../evil?x=1" } },
      },
      project,
      HOST,
    );
    expect(ev.data.repository_name).toBeUndefined();
    expect(ev.data.url).toBe("https://example.backlog.com/projects/PROJ");
    const issue = toActivityEvent(
      { ...base, id: 5, type: 1, content: { key_id: -1 } },
      project,
      HOST,
    );
    expect(issue.data.issue_key).toBeUndefined();
  });

  it("content・createdUser・created が無くても落ちない(未知の type は other)", () => {
    const ev = toActivityEvent({ id: 6, type: 30 }, project, HOST);
    expect(ev.data).toEqual({
      activity_id: 6,
      type: 30,
      type_name: "unknown_30",
      category: "other",
      project_key: "PROJ",
      url: "https://example.backlog.com/projects/PROJ",
    });
    expect(ev.timestamp).toBeUndefined();
  });

  it("全 type(null を含む fixture)の出力が payloadSchema を通る(通らないと SDK が黙って捨てる)", () => {
    const contents: unknown[] = [
      null,
      undefined,
      {},
      { key_id: 1, id: 2, repository: { name: "r" }, number: 3 },
      { key_id: "x", id: "y", repository: null, number: null },
    ];
    for (const type of [...OFFICIAL_ACTIVITY_TYPE_IDS, 27, 99]) {
      for (const content of contents) {
        const ev = toActivityEvent(
          { id: 1, type, content, createdUser: null, created: null } as never,
          project,
          HOST,
        );
        expect(activityPayloadSchema.safeParse(ev.data).success, `type ${type}`).toBe(true);
      }
    }
  });
});
