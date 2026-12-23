/**
 * MCP Events(SEP-3415、`@modelcontextprotocol/server/ext/events`)の拡張を、**要求ごと**に作る(ADR 0022)。
 *
 * - check 型。`events/stream` の 1 要求の中で、SDK が間隔ごとに check を呼ぶ(poll-driven push)。
 *   購読の状態は持たない(cursor はクライアントが持つ)。Durable Objects・KV の追加の書き込みは使わない
 * - 本人のトークンだけを使う(クライアントは要求の grant の props から作る)。利用者をまたぐキャッシュは作らない
 * - delivery は push だけ(poll と webhook を出さない)
 * - check と onSubscribe の例外は、固定文の EventsError に丸める(Backlog の文面・トークンを出さない)
 *
 * stream の終わり方は 2 通り:
 * - terminated(`forbidden` / `unsupported`): 配信中の 403/404、activity の順序違反。再接続しても同じ結果になるもの
 * - 切断(terminated なしで SSE を閉じる。`disconnect`): 締め切り・予算・連続エラー・stream の中の 401。
 *   クライアントが cursor で再接続する前提(401 は、再接続が開く前の検査で HTTP 401 になり、トークンを更新させる)
 *
 * 診断ログに出すのは、stream の開始・終了の理由・check の回数・Backlog の状態コード・位置が進んだかだけ。
 * 値・本文・トークン・cursor の中身は出さない。
 */
import { EventsError, EventsExtension } from "@modelcontextprotocol/server/ext/events";
import { z } from "zod";
import type { BacklogClient } from "../backlog/client";
import {
  BacklogApiError,
  BacklogCallLimitError,
  BacklogUnauthorizedError,
} from "../backlog/client";
import { seg } from "../mcp/args";
import {
  ACTIVITY_CATEGORIES,
  EventArgumentError,
  MAX_PROJECT_KEYS,
  type NormalizedActivityArgs,
  normalizeActivityArgs,
  PROJECT_KEY_PATTERN,
} from "./activity-filter";
import {
  type ActivityLike,
  activityPayloadSchema,
  type ResolvedProject,
  spaceActivityEvents,
  toActivityEvent,
} from "./activity-payload";
import {
  type CursorBinding,
  CursorError,
  decodeCursor,
  encodeCursor,
  hasExactPositionKeys,
  type Positions,
  principalHash,
} from "./cursor";
import {
  ACTIVITY_MAX_PAGES_PER_CHECK,
  activityCallBudget,
  EVENTS_PAGE_SIZE,
  type EventsRuntimeOptions,
  MAX_CONSECUTIVE_ERRORS,
  NOTIFICATION_MAX_PAGES_PER_CHECK,
  notificationCallBudget,
  rateLimitBackoffMs,
  StreamClosedError,
  StreamDeadlineError,
  spaceActivityCallBreakdown,
  streamDeadline,
  withDeadline,
  withStop,
} from "./lifetime";
import {
  type NotificationLike,
  notificationPayloadSchema,
  toNotificationEvent,
} from "./notification-payload";
import {
  type FetchPage,
  latestActivityPosition,
  latestNotificationPosition,
  OrderViolationError,
  scanActivities,
  scanNotifications,
} from "./scan";

export const ACTIVITY_EVENT = "backlog.activity";
export const NOTIFICATION_EVENT = "backlog.notification";
const NOTIFICATION_SOURCE = "notifications";
/** scope=space の cursor の取得元のキー(位置は 1 つ)。 */
const SPACE_SOURCE = "space";
/** activity(scope=project)の cursor の位置のキー: プロジェクト ID(正の整数の 10 進)。 */
const PROJECT_ID_KEY = /^[1-9][0-9]*$/;

export interface EventsDeps {
  spaceHost: string;
  backlogUserId: number;
  /** その要求の Backlog トークンのクライアント。429 の再試行はしない(maxRetries 0)こと。 */
  createClient: (maxApiCalls: number) => BacklogClient;
  /** MCP アクセストークンの期限(Unix 秒)。不明なら undefined。 */
  authExpiresAtSeconds?: number;
  /** Backlog アクセストークンの期限(エポックミリ秒)。 */
  backlogExpiresAtMs: number;
  runtime: EventsRuntimeOptions;
  /** 開始時(SSE の前)に Backlog が 401 を返した。api-handler が HTTP 401 に変換する。 */
  onBacklogUnauthorized: () => void;
  /** stream の中で Backlog が 401 を返した。stale の印を書き終えるまで待つ(失敗しても resolve する)。 */
  markStale: () => Promise<void>;
  /** 要求を切る(terminated を送らずに SSE を閉じる)。 */
  disconnect: () => void;
  now?: () => number;
  /** 診断ログ(値を出さない構造化ログ)。 */
  log?: (entry: Record<string, unknown>) => void;
}

type EndReason =
  | "deadline"
  | "call_budget"
  | "consecutive_errors"
  | "backlog_unauthorized"
  | "forbidden"
  | "order_violation"
  | "start_failed"
  | "client_closed";

interface StreamState {
  name: string;
  client: BacklogClient;
  deadline: number;
  timer?: ReturnType<typeof setTimeout>;
  /** 開始時の check が済み、SSE が開いた。 */
  started: boolean;
  /** 開始時の check の途中で締め切りを過ぎた。 */
  expired: boolean;
  ended: boolean;
  endReason?: EndReason;
  checks: number;
  consecutiveErrors: number;
  consecutive429: number;
  nextAllowedAt: number;
  principal?: string;
  activity?: NormalizedActivityArgs;
  projects?: ResolvedProject[];
}

const ACTIVITY_DESCRIPTION =
  "[beta] Recent Backlog activity (issues, wiki, files, Git, pull requests, documents, ...), checked every 30 " +
  'seconds with your own Backlog permissions. arguments: scope (required): "project" with project_keys (1-5), or ' +
  '"space" for the whole space (no project_keys). With scope "space", metadata of projects you have not joined ' +
  "(project_key, issue_key, type, user IDs, wiki id, repository name, URL) may be delivered; this has not been " +
  "verified yet (the authorization matrix is pending). In a busy space, truncated is set on every check: scope " +
  '"space" is an observation of recent events, not a full sync. Optional categories / ' +
  "activity_type_ids (AND). The payload is minimal " +
  "(no summaries, comments or user names): fetch details with the tools. Best effort: a stream ends after at most " +
  "15 minutes; reconnect with the last cursor to resume.";

const NOTIFICATION_DESCRIPTION =
  "[beta] Your own Backlog notifications, newly added ones only (read-state changes are not tracked, and nothing is " +
  "marked as read). Checked every 30 seconds. No arguments. The payload is minimal (no descriptions, comments or " +
  "names): fetch details with the tools. Best effort: a stream ends after at most 15 minutes; reconnect with the " +
  "last cursor to resume.";

const activityInputSchema = z
  .object({
    scope: z
      .enum(["project", "space"])
      .describe(
        'Required. "project": watch the listed projects. "space": watch the whole space (unverified whether projects you have not joined are excluded).',
      ),
    project_keys: z
      .array(z.string())
      .max(MAX_PROJECT_KEYS)
      .optional()
      .describe(
        `Project keys to watch (1-${MAX_PROJECT_KEYS}). Required with scope "project"; not allowed with scope "space".`,
      ),
    categories: z
      .array(z.enum(ACTIVITY_CATEGORIES))
      .min(1)
      .optional()
      .describe("Optional. Only these categories (AND with activity_type_ids)."),
    activity_type_ids: z
      .array(z.number().int())
      .min(1)
      .optional()
      .describe("Optional. Only these Backlog activity type IDs (AND with categories)."),
  })
  .strict();

const notificationInputSchema = z.object({}).strict();

/** 固定文の EventsError(Backlog の文面・値を含めない)。 */
const fixed = {
  argument: (message: string) =>
    new EventsError("invalidParams", message, { code: "argument_error" }),
  cursor: () =>
    new EventsError(
      "invalidParams",
      "The cursor does not belong to this subscription (event, arguments or user differ) or is broken. Subscribe again without a cursor.",
      { code: "argument_error" },
    ),
  unauthorized: () =>
    new EventsError(
      "forbidden",
      "Backlog rejected the access token. Refresh the token and reconnect.",
      {
        reason: "backlog_unauthorized",
      },
    ),
  forbidden: () =>
    new EventsError("forbidden", "Backlog denied access to a watched resource.", {
      reason: "forbidden",
    }),
  notFound: () =>
    new EventsError("notFound", "A watched Backlog project was not found.", {
      reason: "not_found",
    }),
  rateLimited: () =>
    new EventsError("resourceExhausted", "Backlog rate limit reached. Retry later.", {
      reason: "rate_limited",
    }),
  budget: () =>
    new EventsError("resourceExhausted", "Backlog API call budget for this stream was exhausted.", {
      reason: "call_budget",
    }),
  deadline: () =>
    new EventsError("resourceExhausted", "The stream reached its lifetime. Reconnect.", {
      reason: "deadline",
    }),
  upstream: () =>
    new EventsError("resourceExhausted", "Backlog request failed. Retrying at the next check.", {
      reason: "upstream_error",
    }),
  order: () =>
    new EventsError(
      "unsupported",
      "Backlog returned activities out of order; the stream was closed without delivering them.",
      { reason: "order_violation" },
    ),
};

function defaultLog(entry: Record<string, unknown>): void {
  console.log(JSON.stringify(entry));
}

/**
 * 購読の状態が無いときのエラー。stream が終わる種類(SDK の TERMINAL_KINDS: forbidden / notFound / unsupported)にする。
 * 終わらない種類だと、締め切りのタイマーも無いまま間隔ごとにエラーを出し続けるため(cto 決裁 第 5 報)。
 */
export function missingSubscriptionState(): EventsError {
  return new EventsError("unsupported", "Subscription state is missing. Subscribe again.", {
    reason: "missing_state",
  });
}

export function createEventsExtension(deps: EventsDeps): EventsExtension {
  const now = deps.now ?? (() => Date.now());
  const log = deps.log ?? defaultLog;
  const states = new Map<string, StreamState>();
  let principalPromise: Promise<string> | undefined;
  const principal = () => {
    principalPromise ??= principalHash(deps.spaceHost, deps.backlogUserId);
    return principalPromise;
  };

  const extension = new EventsExtension({
    checkIntervalMs: deps.runtime.checkIntervalMs,
    // SDK が報告するだけの誤り(payload の不一致など)。文面に値が混ざりうるので、種類だけを出す。
    onerror: (error) => log({ event: "events_sdk_error", error_name: error.name }),
  });

  function endLog(state: StreamState, reason: EndReason) {
    if (state.ended) return;
    state.ended = true;
    state.endReason = reason;
    if (state.timer !== undefined) clearTimeout(state.timer);
    log({ event: "events_stream_end", name: state.name, reason, checks: state.checks });
  }

  /** terminated を送らずに切る。開始前(SSE の前)なら、check の後で開始時のエラーとして返す。 */
  function close(state: StreamState, reason: EndReason) {
    if (!state.started) {
      state.expired = true;
      return;
    }
    endLog(state, reason);
    deps.disconnect();
  }

  function begin(name: string, subscriptionId: string, signal: AbortSignal, formula: number) {
    const started = now();
    const budget = deps.runtime.callBudgetOverride ?? formula;
    const deadline = streamDeadline({
      now: started,
      authExpiresAtSeconds: deps.authExpiresAtSeconds,
      backlogExpiresAtMs: deps.backlogExpiresAtMs,
      maxLifetimeMs: deps.runtime.maxLifetimeMs,
    });
    const state: StreamState = {
      name,
      // 各 fetch の前に、stream が閉じていないか(切断・終了)と締め切りを見る。当たれば呼ばない。
      // 応答待ちの fetch は中断しない(次を始めないだけ)。
      client: withStop(
        withDeadline(deps.createClient(budget), deadline, now),
        () => signal.aborted || state.ended,
      ),
      deadline,
      started: false,
      expired: false,
      ended: false,
      checks: 0,
      consecutiveErrors: 0,
      consecutive429: 0,
      nextAllowedAt: 0,
    };
    states.set(subscriptionId, state);
    state.timer = setTimeout(() => close(state, "deadline"), Math.max(0, state.deadline - started));
    signal.addEventListener("abort", () => {
      if (state.timer !== undefined) clearTimeout(state.timer);
    });
    log({ event: "events_stream_start", name, call_budget: budget });
    return state;
  }

  function stateOf(subscriptionId: string): StreamState {
    const state = states.get(subscriptionId);
    // onSubscribe が必ず先に走る(SDK の open)。無ければ実装の誤りなので、stream を終わらせる種類にする。
    if (!state) throw missingSubscriptionState();
    return state;
  }

  function finish(subscriptionId: string) {
    const state = states.get(subscriptionId);
    if (!state) return;
    endLog(state, state.endReason ?? "client_closed");
    states.delete(subscriptionId);
  }

  type CheckRun = () => Promise<{
    cursor: string;
    events: unknown[];
    truncated: boolean;
    advanced: boolean;
    extra?: Record<string, unknown>;
  }>;

  /** check の共通部分: 締め切り・429 の待ち・例外の丸め・診断ログ。 */
  async function guarded(state: StreamState, cursor: string | null, run: CheckRun) {
    const start = !state.started;
    try {
      return await guardedCheck(state, start, cursor, run);
    } catch (error) {
      // 開始時(SSE の前)の失敗。理由を決めていなければ start_failed として終わりのログに出す(Carbon の指摘 6)。
      if (start) state.endReason ??= "start_failed";
      throw error;
    }
  }

  async function guardedCheck(
    state: StreamState,
    start: boolean,
    cursor: string | null,
    run: CheckRun,
  ) {
    const same = { events: [], cursor };
    if (state.ended) return same;
    if (now() >= state.deadline) {
      if (start) throw fixed.deadline();
      close(state, "deadline");
      return same;
    }
    if (now() < state.nextAllowedAt) {
      log({
        event: "events_check",
        name: state.name,
        check: state.checks,
        skipped: "rate_limited",
      });
      return same;
    }
    state.checks++;
    try {
      const result = await run();
      state.consecutiveErrors = 0;
      state.consecutive429 = 0;
      log({
        event: "events_check",
        name: state.name,
        check: state.checks,
        status: 200,
        advanced: result.advanced,
        ...(result.truncated ? { truncated: true } : {}),
        ...result.extra,
      });
      if (start) {
        if (state.expired) throw fixed.deadline();
        state.started = true;
      }
      return {
        events: result.events as never[],
        cursor: result.cursor,
        ...(result.truncated ? { truncated: true } : {}),
      };
    } catch (error) {
      return handleError(state, start, cursor, error);
    }
  }

  async function handleError(
    state: StreamState,
    start: boolean,
    cursor: string | null,
    error: unknown,
  ): Promise<{ events: never[]; cursor: string | null }> {
    const same = { events: [] as never[], cursor };
    // 切断・終了で次の呼び出しをやめた(中断)。Backlog の障害ではないので、ログにも連続エラーにも数えず、cursor は進めない。
    if (error instanceof StreamClosedError) return same;
    const status = error instanceof BacklogApiError ? error.status : undefined;
    log({
      event: "events_check",
      name: state.name,
      check: state.checks,
      ...(status === undefined
        ? { error_name: error instanceof Error ? error.name : typeof error }
        : { status }),
    });
    if (error instanceof EventsError) throw error;
    if (error instanceof EventArgumentError) throw fixed.argument(error.message);
    if (error instanceof CursorError) throw fixed.cursor();
    if (error instanceof BacklogUnauthorizedError) {
      if (start) {
        deps.onBacklogUnauthorized();
        throw fixed.unauthorized();
      }
      await deps.markStale();
      close(state, "backlog_unauthorized");
      return same;
    }
    if (error instanceof BacklogCallLimitError) {
      if (start) throw fixed.budget();
      close(state, "call_budget");
      return same;
    }
    if (error instanceof StreamDeadlineError) {
      if (start) throw fixed.deadline();
      close(state, "deadline");
      return same;
    }
    if (error instanceof OrderViolationError) {
      state.endReason = "order_violation";
      throw fixed.order();
    }
    if (status === 403 || status === 404) {
      state.endReason = "forbidden";
      // 開始時は SSE の前のエラー。配信中は購読全体を forbidden で終える(terminated)。
      throw start && status === 404 ? fixed.notFound() : fixed.forbidden();
    }
    if (status === 429) {
      state.consecutive429++;
      state.nextAllowedAt =
        now() + rateLimitBackoffMs(state.consecutive429, deps.runtime.checkIntervalMs);
      // 開始時の check の途中で締め切りを過ぎていたら、SSE を開かずに締め切りのエラーにする(Carbon の指摘 5)。
      if (start && (state.expired || now() >= state.deadline)) throw fixed.deadline();
      if (start && cursor === null) throw fixed.rateLimited();
      // push は nextPollMs を見ないので、待ちの間は Backlog を呼ばずに同じ cursor を返す。stream は終わらせない。
      if (start) state.started = true;
      return same;
    }
    state.consecutiveErrors++;
    if (!start && state.consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
      close(state, "consecutive_errors");
      return same;
    }
    // 位置を進めず、error の通知を出して、次の間隔で再試行する(SDK が notifications/events/error を送る)。
    throw fixed.upstream();
  }

  // ---- backlog.activity ----

  const activityHandle = extension.registerEvent(ACTIVITY_EVENT, {
    description: ACTIVITY_DESCRIPTION,
    inputSchema: activityInputSchema,
    payloadSchema: activityPayloadSchema,
    delivery: { poll: false, webhook: false },
    onSubscribe(ctx, args) {
      let normalized: NormalizedActivityArgs;
      try {
        normalized = normalizeActivityArgs(args);
      } catch (error) {
        if (error instanceof EventArgumentError) throw fixed.argument(error.message);
        throw error;
      }
      const budget =
        normalized.project_keys === null
          ? spaceActivityCallBreakdown(deps.runtime).total
          : activityCallBudget({ projects: normalized.project_keys.length, ...deps.runtime });
      const state = begin(ACTIVITY_EVENT, ctx.subscriptionId, ctx.signal, budget);
      state.activity = normalized;
    },
    onUnsubscribe(ctx) {
      finish(ctx.subscriptionId);
    },
    check(ctx, _args, cursor) {
      const state = stateOf(ctx.subscriptionId);
      return guarded(state, cursor, () => activityCheck(state, cursor));
    },
  });
  void activityHandle;

  async function activityCheck(state: StreamState, cursor: string | null) {
    const args = state.activity as NormalizedActivityArgs;
    state.principal ??= await principal();
    const binding = {
      name: ACTIVITY_EVENT,
      args: {
        scope: args.scope,
        project_keys: args.project_keys,
        categories: args.categories,
        activity_type_ids: args.activity_type_ids,
      },
      principal: state.principal,
    };
    // cursor の検証は Backlog を呼ぶ前に済ませる(不一致・壊れた値は invalidParams)。
    // scope が違えば arguments が違うので、project の cursor と space の cursor は互いに拒否される。
    const positions = cursor === null ? null : decodeCursor(cursor, binding);
    if (args.project_keys === null) return spaceActivityCheck(state, args, binding, positions);
    // 位置のキーは、プロジェクトの数だけの正の整数(プロジェクト ID)。解決(Backlog)の前に形と数を見る。
    if (positions !== null) {
      const keys = Object.keys(positions);
      if (keys.length !== args.project_keys.length || !keys.every((k) => PROJECT_ID_KEY.test(k))) {
        throw new CursorError("projects differ");
      }
    }

    state.projects ??= await resolveProjects(state.client, args.project_keys);
    const projects = state.projects;
    // 要素ごとに比べる(join(",") だと `{"10,11": n}` が通る。Carbon の指摘 1)。
    if (
      positions !== null &&
      !hasExactPositionKeys(
        positions,
        projects.map((p) => String(p.id)),
      )
    ) {
      throw new CursorError("projects differ");
    }

    const fetchFor =
      (project: ResolvedProject): FetchPage<ActivityLike> =>
      async ({ maxId, count }) =>
        (await state.client.request<ActivityLike[]>("GET", `/projects/${project.id}/activities`, {
          query: { count, maxId, order: "desc", activityTypeId: args.type_ids ?? [] },
        })) ?? [];

    const next: Positions = {};
    if (positions === null) {
      for (const project of projects) {
        next[String(project.id)] = await latestActivityPosition(fetchFor(project));
      }
      return { cursor: encodeCursor(binding, next), events: [], truncated: false, advanced: true };
    }

    const allowed = args.type_ids === null ? null : new Set(args.type_ids);
    const events = [];
    let truncated = false;
    let advanced = false;
    let invalidIds = 0;
    let behind = 0;
    for (const project of projects) {
      const from = positions[String(project.id)] as number;
      const scan = await scanActivities(fetchFor(project), from, {
        maxPages: ACTIVITY_MAX_PAGES_PER_CHECK,
        pageSize: EVENTS_PAGE_SIZE,
      });
      for (const activity of scan.items) {
        // Backlog が activityTypeId[] で絞らずに返しても、絞り込みの外の種類は配らない(位置は進める)。
        if (allowed !== null && !allowed.has(activity.type)) continue;
        events.push(toActivityEvent(activity, project, deps.spaceHost));
      }
      next[String(project.id)] = scan.position;
      truncated ||= scan.truncated;
      advanced ||= scan.position !== from;
      invalidIds += scan.invalidIds;
      // 最新の ID が位置より小さい(削除など)。閉じると再接続を繰り返すので、診断ログだけに出す。
      if (scan.behindPosition) behind++;
    }
    const extra: Record<string, unknown> = {};
    if (invalidIds > 0) extra.invalid_ids = invalidIds;
    if (behind > 0) extra.behind_position = behind;
    return { cursor: encodeCursor(binding, next), events, truncated, advanced, extra };
  }

  /** scope=space(段 3b): GET /space/activities を desc で 1 つの取得元として読む。プロジェクトは各アクティビティから取る。 */
  async function spaceActivityCheck(
    state: StreamState,
    args: NormalizedActivityArgs,
    binding: CursorBinding,
    positions: Positions | null,
  ) {
    if (positions !== null && !hasExactPositionKeys(positions, [SPACE_SOURCE])) {
      throw new CursorError("source differs");
    }
    const fetchPage: FetchPage<ActivityLike> = async ({ maxId, count }) =>
      (await state.client.request<ActivityLike[]>("GET", "/space/activities", {
        query: { count, maxId, order: "desc", activityTypeId: args.type_ids ?? [] },
      })) ?? [];
    if (positions === null) {
      const position = await latestActivityPosition(fetchPage);
      return {
        cursor: encodeCursor(binding, { [SPACE_SOURCE]: position }),
        events: [],
        truncated: false,
        advanced: true,
      };
    }
    const from = positions[SPACE_SOURCE] as number;
    const scan = await scanActivities(fetchPage, from, {
      maxPages: ACTIVITY_MAX_PAGES_PER_CHECK,
      pageSize: EVENTS_PAGE_SIZE,
    });
    const allowed = args.type_ids === null ? null : new Set(args.type_ids);
    // project があるはずの種類で project が欠けている・壊れているものは配らない。件数だけを記録し、truncated を付ける。
    const { events, invalidProject } = spaceActivityEvents(scan.items, allowed, deps.spaceHost);
    const extra: Record<string, unknown> = {};
    if (scan.invalidIds > 0) extra.invalid_ids = scan.invalidIds;
    if (invalidProject > 0) extra.invalid_project = invalidProject;
    if (scan.behindPosition) extra.behind_position = 1;
    return {
      cursor: encodeCursor(binding, { [SPACE_SOURCE]: scan.position }),
      events,
      truncated: scan.truncated || invalidProject > 0,
      advanced: scan.position !== from,
      extra,
    };
  }

  // ---- backlog.notification ----

  extension.registerEvent(NOTIFICATION_EVENT, {
    description: NOTIFICATION_DESCRIPTION,
    inputSchema: notificationInputSchema,
    payloadSchema: notificationPayloadSchema,
    delivery: { poll: false, webhook: false },
    onSubscribe(ctx) {
      begin(
        NOTIFICATION_EVENT,
        ctx.subscriptionId,
        ctx.signal,
        notificationCallBudget(deps.runtime),
      );
    },
    onUnsubscribe(ctx) {
      finish(ctx.subscriptionId);
    },
    check(ctx, _args, cursor) {
      const state = stateOf(ctx.subscriptionId);
      return guarded(state, cursor, () => notificationCheck(state, cursor));
    },
  });

  async function notificationCheck(state: StreamState, cursor: string | null) {
    state.principal ??= await principal();
    const binding = { name: NOTIFICATION_EVENT, args: {}, principal: state.principal };
    const positions = cursor === null ? null : decodeCursor(cursor, binding);
    if (positions !== null && !hasExactPositionKeys(positions, [NOTIFICATION_SOURCE])) {
      throw new CursorError("source differs");
    }
    // 取得だけ。既読化の API は呼ばない(GET は既読にしない前提。manual-verification で確かめる)。
    const fetchPage: FetchPage<NotificationLike> = async ({ maxId, count }) =>
      (await state.client.request<NotificationLike[]>("GET", "/notifications", {
        // 並びは order=desc を明示する(Backlog の既定も desc。並びの基準は公式に書かれていない。ADR 0022)。
        query: { count, maxId, order: "desc" },
      })) ?? [];

    if (positions === null) {
      const position = await latestNotificationPosition(fetchPage);
      return {
        cursor: encodeCursor(binding, { [NOTIFICATION_SOURCE]: position }),
        events: [],
        truncated: false,
        advanced: true,
      };
    }
    const from = positions[NOTIFICATION_SOURCE] as number;
    const scan = await scanNotifications(fetchPage, from, {
      maxPages: NOTIFICATION_MAX_PAGES_PER_CHECK,
      pageSize: EVENTS_PAGE_SIZE,
    });
    const principalValue = state.principal;
    return {
      cursor: encodeCursor(binding, { [NOTIFICATION_SOURCE]: scan.position }),
      events: scan.items.map((n) => toNotificationEvent(n, deps.spaceHost, principalValue)),
      truncated: scan.truncated,
      advanced: scan.position !== from,
      extra: {
        ...(scan.knownBeforeNew > 0 ? { known_before_new: scan.knownBeforeNew } : {}),
        ...(scan.outOfOrder > 0 ? { out_of_order: scan.outOfOrder } : {}),
        ...(scan.invalidIds > 0 ? { invalid_ids: scan.invalidIds } : {}),
      },
    };
  }

  return extension;
}

/** project key → ID。Backlog の応答を形で検証する(URL と eventId に使うため)。 */
async function resolveProjects(
  client: BacklogClient,
  keys: readonly string[],
): Promise<ResolvedProject[]> {
  const projects: ResolvedProject[] = [];
  for (const key of keys) {
    const project = await client.request<{ id?: unknown; projectKey?: unknown }>(
      "GET",
      `/projects/${seg(key)}`,
    );
    const id = project?.id;
    const projectKey = project?.projectKey;
    if (
      typeof id !== "number" ||
      !Number.isSafeInteger(id) ||
      id <= 0 ||
      typeof projectKey !== "string" ||
      !PROJECT_KEY_PATTERN.test(projectKey)
    ) {
      throw new BacklogApiError(0, { reason: "Unexpected project shape." });
    }
    // 数字だけのキー(例 2026)は Backlog が ID と解釈して別のプロジェクトを返しうるので、キーを照合する。
    // 文面に Backlog の応答は入れない(要求した側のキーだけ)。
    if (projectKey !== key) {
      throw new EventArgumentError(`project_keys と一致するプロジェクトが取れなかった: ${key}`);
    }
    projects.push({ id, key: projectKey });
  }
  return projects;
}
