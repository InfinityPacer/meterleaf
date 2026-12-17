import { manualAccountPlans } from "../shared/account-plan";
import type { LedgerUpdateStatus } from "../shared/live-status";
import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { dateRangeSchema, type DateRange } from "../shared/date-range";
import type { LedgerSnapshot } from "../shared/report";
import { silentLogger, type DiagnosticsLogger } from "./diagnostics";
import { encodeLedger } from "../shared/ledger-wire";
import type { SyncStatus } from "./sync";
import { registerResponseCompression } from "./response-compression";
import {
  registerCollectorAccountDisplayRoute,
  registerIngestRoutes,
  registerQuotaSummaryRoute,
  type IngestTarget,
} from "./ingest";
import type { QuotaSummary } from "../shared/quota-summary";
import { registerOtelRoutes } from "./otel";
import {
  registerGithubAuth,
  type GithubAuthConfig,
  type GithubClient,
} from "./auth";
import { z } from "zod";
import type { AccountMergeState } from "../domain/account-merge";
import {
  createLedgerView,
  type LedgerView,
  type ReportBuilding,
  type ViewQuery,
} from "../shared/ledger-view";

interface AppOptions {
  ledgerStatus?: () => LedgerUpdateStatus;
  accountMerge?: {
    read(): AccountMergeState;
    write(id: string, targetId: string | null): AccountMergeState;
  };
  /** 本地账户展示状态，不向连接器透传写操作。 */
  accountArchive?: {
    read(): string[];
    write(id: string, archived: boolean): string[];
    hidden(): string[];
    hide(id: string): string[];
    aliases(): Record<string, string>;
    setAlias(id: string, alias: string | null): Record<string, string>;
    /** 用户指定的套餐；不支持的账本不提供。 */
    plans?(): Record<string, string>;
    setPlan?(id: string, plan: string | null): Record<string, string>;
    /** 本地标记为共享的账户列表；不支持的账本不提供。 */
    shared?(): string[];
    setShared?(id: string, shared: boolean): string[];
    /** 跨端同步的账户展示顺序与平台分组偏好；不支持的账本不提供。grouping 为 null 表示尚未显式设置。 */
    order?(): string[];
    setOrder?(order: string[]): string[];
    grouping?(): boolean | null;
    setGrouping?(grouping: boolean): boolean;
  };
  snapshot: (days: number, dateRange?: DateRange) => LedgerSnapshot;
  view?: (query: ViewQuery, refresh?: boolean) => Promise<LedgerView>;
  webRoot?: string;
  diagnostics?: DiagnosticsLogger;
  /** 本机采集器的推送入口；未配置写入密钥时不注册。 */
  ingest?: IngestTarget;
  /** 采集器凭写入密钥读取的订阅额度摘要；需同时配置 ingest。 */
  quotaSummary?: (options?: {
    activeRefresh?: boolean;
    sourceId?: string;
  }) => Promise<QuotaSummary>;
  /** 未配置时不做认证，由部署方在反向代理层负责。 */
  githubAuth?: GithubAuthConfig;
  githubClient?: GithubClient;
  now?: () => number;
  sync?: {
    status(): SyncStatus;
    requestSync(): unknown;
    setAutoSync(enabled: boolean): unknown;
    updatePresence?(id: string, visible: boolean): void;
  };
  /** 服务端自行读取的供应商额度，只在有页面在线时刷新。 */
  providerQuotas?: { updatePresence(id: string, visible: boolean): void };
}
function isReportBuilding(
  error: unknown,
): error is { code: "ERR_REPORT_BUILDING"; since: string } {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "ERR_REPORT_BUILDING" &&
    typeof (error as { since?: unknown }).since === "string"
  );
}

/** 服务读写本地账本状态；上游保持只读。配置 GitHub 登录时由服务自身认证，否则交给外部反代。 */
export function createApp({
  snapshot,
  ledgerStatus,
  view,
  webRoot,
  diagnostics = silentLogger,
  sync,
  providerQuotas,
  accountArchive,
  accountMerge,
  ingest,
  quotaSummary,
  githubAuth,
  githubClient,
  now,
}: AppOptions) {
  const app = Fastify({ logger: false });
  registerResponseCompression(app);
  app.addHook("onRequest", async (request, reply) => {
    reply.header("X-Request-Id", request.id);
  });
  // 在压缩钩子之后记录发送前耗时；只暴露数值，不包含查询条件或来源信息。
  app.addHook("onSend", async (request, reply, payload) => {
    if (request.routeOptions.url === "/api/view") {
      const report = reply.getHeader("Server-Timing");
      reply.header(
        "Server-Timing",
        `${report ? `${report}, ` : ""}app;dur=${reply.elapsedTime.toFixed(2)}`,
      );
    }
    return payload;
  });
  app.addHook("onResponse", async (request, reply) => {
    // 仅记录路由模板，不复制查询串、请求头或正文。
    diagnostics.log(
      reply.statusCode >= 400 ? "warn" : "debug",
      "http.completed",
      {
        requestId: request.id,
        method: request.method,
        route: request.routeOptions.url ?? "unmatched",
        statusCode: reply.statusCode,
        durationMs: Math.round(reply.elapsedTime),
      },
    );
  });
  if (githubAuth)
    registerGithubAuth(app, githubAuth, {
      client: githubClient,
      now,
      diagnostics,
    });
  app.get("/api/health", () => ({ status: "ok" }));
  app.get(
    "/api/accounts/merge",
    () => accountMerge?.read() ?? { writable: false, accounts: [], links: [] },
  );
  app.put("/api/accounts/merge", (request, reply) => {
    const id = z.string().min(1).max(512);
    const parsed = z
      .object({ id, targetId: id.nullable() })
      .strict()
      .safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "合并参数无效" });
    if (!accountMerge)
      return reply.code(503).send({ error: "当前账本不支持合并" });
    try {
      return accountMerge.write(parsed.data.id, parsed.data.targetId);
    } catch (error) {
      if (
        error instanceof Error &&
        /^(账户不存在|不能|请先|请选择)/.test(error.message)
      )
        return reply.code(400).send({ error: error.message });
      throw error;
    }
  });
  if (ingest) {
    registerIngestRoutes(app, ingest, diagnostics);
    // 同一把写入密钥也接收 Claude Code 的 OTEL 日志；只补充请求归属。
    registerOtelRoutes(app, ingest, diagnostics);
    if (quotaSummary) registerQuotaSummaryRoute(app, ingest.keys, quotaSummary);
    if (accountArchive?.setOrder || accountArchive?.setGrouping) {
      registerCollectorAccountDisplayRoute(app, ingest.keys, {
        read: () => ({
          order: accountArchive.order?.() ?? [],
          grouping: accountArchive.grouping?.() ?? false,
        }),
        setOrder: accountArchive.setOrder,
        setGrouping: accountArchive.setGrouping,
      });
    }
  }
  const displayState = () => ({
    archived: accountArchive?.read() ?? [],
    hidden: accountArchive?.hidden() ?? [],
    aliases: accountArchive?.aliases() ?? {},
    plans: accountArchive?.plans?.() ?? {},
    shared: accountArchive?.shared?.() ?? [],
    order: accountArchive?.order?.() ?? [],
    grouping: accountArchive?.grouping?.() ?? null,
    writable: Boolean(accountArchive),
  });
  app.get("/api/accounts/archive", displayState);
  app.put("/api/accounts/archive", (request, reply) => {
    const id = z.string().min(1).max(512);
    const orderId = z.string().min(1).max(4096);
    const parsed = z
      .union([
        z.object({ id, archived: z.boolean() }).strict(),
        z.object({ id, hidden: z.literal(true) }).strict(),
        // 空白别名等同于清除，恢复上游名称。
        z
          .object({
            id,
            alias: z
              .string()
              .trim()
              .max(40)
              .transform((value) => value || null)
              .nullable(),
          })
          .strict(),
        // null 恢复自动识别。
        z.object({ id, plan: z.enum(manualAccountPlans).nullable() }).strict(),
        z.object({ id, shared: z.boolean() }).strict(),
        z.object({ order: z.array(orderId) }).strict(),
        z.object({ grouping: z.boolean() }).strict(),
      ])
      .safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "归档参数无效" });
    if (!accountArchive)
      return reply.code(503).send({ error: "当前账本不支持归档" });
    const change = parsed.data;
    if ("plan" in change && !accountArchive.setPlan)
      return reply.code(503).send({ error: "当前账本不支持指定套餐" });
    if ("shared" in change && !accountArchive.setShared)
      return reply.code(503).send({ error: "当前账本不支持共享账户标记" });
    if ("order" in change && !accountArchive.setOrder)
      return reply.code(503).send({ error: "当前账本不支持账户排序" });
    if ("grouping" in change && !accountArchive.setGrouping)
      return reply.code(503).send({ error: "当前账本不支持平台分组" });
    if ("order" in change) accountArchive.setOrder!(change.order);
    else if ("grouping" in change) accountArchive.setGrouping!(change.grouping);
    else if ("hidden" in change) accountArchive.hide(change.id);
    else if ("plan" in change) accountArchive.setPlan!(change.id, change.plan);
    else if ("shared" in change)
      accountArchive.setShared!(change.id, change.shared);
    else if ("alias" in change)
      accountArchive.setAlias(change.id, change.alias ?? null);
    else accountArchive.write(change.id, change.archived);
    diagnostics.info("account.display_updated", {
      action:
        "order" in change
          ? "reorder"
          : "grouping" in change
            ? change.grouping
              ? "enable-grouping"
              : "disable-grouping"
            : "hidden" in change
              ? "hide"
              : "plan" in change
                ? change.plan
                  ? "set-plan"
                  : "reset-plan"
                : "shared" in change
                  ? change.shared
                    ? "mark-shared"
                    : "unmark-shared"
                  : "alias" in change
                    ? change.alias
                      ? "rename"
                      : "reset-name"
                    : change.archived
                      ? "archive"
                      : "restore",
    });
    return displayState();
  });
  app.get("/api/view", async (request, reply) => {
    const parsed = z
      .object({
        days: z.coerce
          .number()
          .refine((n) => [1, 7, 30].includes(n))
          .optional(),
        from: z.string().optional(),
        to: z.string().optional(),
        /** 兼容旧版前端缓存可能携带的参数，服务端已统一单一标准 API 估值，忽略该值。 */
        usdBasis: z.enum(["subscription", "api"]).optional(),
        refresh: z.enum(["true", "false"]).default("true"),
        model: z.string().max(256).default("all"),
        account: z.string().max(256).default("all"),
        search: z.string().max(256).default(""),
        unit: z.enum(["usd", "tokens"]).default("usd"),
        granularity: z.enum(["hour", "day", "week"]).default("day"),
        dimension: z
          .enum(["hour", "day", "week", "model", "account"])
          .default("day"),
        page: z.coerce.number().int().min(0).max(1_000_000).default(0),
        pageSize: z.coerce.number().int().min(1).max(100).default(12),
        sort: z
          .enum([
            "occurredAt",
            "model",
            "accountId",
            "input",
            "cacheRead",
            "cacheRate",
            "output",
            "firstTokenMs",
            "durationMs",
            "usd",
          ])
          .default("occurredAt"),
        desc: z.enum(["true", "false"]).default("true"),
      })
      .strict()
      .safeParse(request.query);
    if (!parsed.success)
      return reply.code(400).send({ error: "invalid-view-query" });
    const q = parsed.data;
    let dateRange: DateRange | undefined;
    if (q.from !== undefined || q.to !== undefined) {
      const range = dateRangeSchema.safeParse({ from: q.from, to: q.to });
      if (!range.success || q.days !== undefined)
        return reply.code(400).send({ error: "invalid-date-range" });
      dateRange = range.data;
    }
    const query: ViewQuery = {
      filter: {
        days: q.days ?? 7,
        dateRange,
        model: q.model,
        account: q.account,
        search: q.search,
      },
      unit: q.unit,
      granularity: q.granularity,
      dimension: q.dimension,
      page: q.page,
      pageSize: q.pageSize,
      sort: q.sort,
      desc: q.desc === "true",
    };
    reply.header("Cache-Control", "no-store");
    const started = performance.now();
    try {
      return view
        ? await view(query, q.refresh === "true")
        : createLedgerView(snapshot(query.filter.days, dateRange), query);
    } catch (error) {
      if (isReportBuilding(error)) {
        const body: ReportBuilding = { status: "building", since: error.since };
        return reply.code(202).send(body);
      }
      throw error;
    } finally {
      // 包括视图缓存读取或 worker 等待，但不包括响应编码、压缩和网络传输。
      reply.header(
        "Server-Timing",
        `report;dur=${(performance.now() - started).toFixed(2)}`,
      );
    }
  });
  const readSyncStatus = () => ({
    ...(sync?.status() ?? { unavailable: true }),
    ...(ledgerStatus ? { ledger: ledgerStatus() } : {}),
  });
  app.get("/api/sync", (_request, reply) => {
    reply.header("Cache-Control", "no-store");
    return readSyncStatus();
  });
  app.post<{ Body: { id?: unknown; visible?: unknown } }>(
    "/api/sync/presence",
    (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const { id, visible } = request.body ?? {};
      if (
        typeof id !== "string" ||
        !/^[a-zA-Z0-9-]{1,64}$/.test(id) ||
        typeof visible !== "boolean"
      )
        return reply.code(400).send({ error: "invalid-page-presence" });
      sync?.updatePresence?.(id, visible);
      providerQuotas?.updatePresence(id, visible);
      return readSyncStatus();
    },
  );
  app.post("/api/sync", (_request, reply) => {
    reply.header("Cache-Control", "no-store");
    if (!sync) return reply.code(409).send({ error: "sync-unavailable" });
    sync.requestSync();
    diagnostics.info("sync.requested", {
      requestId: _request.id,
      trigger: "manual",
    });
    return reply.code(202).send(sync.status());
  });
  app.put<{ Body: { enabled?: unknown } }>(
    "/api/sync/automatic",
    (request, reply) => {
      if (!sync) return reply.code(409).send({ error: "sync-unavailable" });
      if (typeof request.body?.enabled !== "boolean")
        return reply.code(400).send({ error: "enabled-must-be-boolean" });
      sync.setAutoSync(request.body.enabled);
      diagnostics.info("sync.automatic_changed", {
        requestId: request.id,
        enabled: request.body.enabled,
      });
      return sync.status();
    },
  );
  app.get<{
    Querystring: {
      days?: string;
      from?: string;
      to?: string;
      usdBasis?: string;
      compact?: string;
    };
  }>("/api/ledger", (request, reply) => {
    const hasFrom = request.query.from !== undefined;
    const hasTo = request.query.to !== undefined;
    const hasDays = request.query.days !== undefined;
    if (hasFrom !== hasTo || (hasFrom && hasTo && hasDays))
      return reply.code(400).send({
        error:
          "from and to must be provided together and cannot be combined with days",
      });

    const days = Number(request.query.days ?? "30");
    if (![1, 7, 30].includes(days))
      return reply.code(400).send({ error: "days must be 1, 7, or 30" });

    let dateRange: DateRange | undefined;
    if (hasFrom && hasTo) {
      const parsed = dateRangeSchema.safeParse({
        from: request.query.from,
        to: request.query.to,
      });
      if (!parsed.success)
        return reply.code(400).send({
          error: "from and to must be valid YYYY-MM-DD dates with from <= to",
        });
      dateRange = parsed.data;
    }

    const usdBasis = request.query.usdBasis;
    if (
      usdBasis !== undefined &&
      usdBasis !== "api" &&
      usdBasis !== "subscription"
    )
      return reply
        .code(400)
        .send({ error: "usdBasis must be subscription or api" });
    reply.header("Cache-Control", "no-store");
    const result = snapshot(days, dateRange);
    return request.query.compact === "1" ? encodeLedger(result) : result;
  });
  app.setErrorHandler((error, request, reply) => {
    // 超限在 Fastify 解析阶段抛出。5xx 会让采集器与 OTLP 导出器反复重试同一批，
    // 413 才会让它们丢弃并继续后续批次。
    if ((error as { code?: unknown }).code === "FST_ERR_CTP_BODY_TOO_LARGE") {
      diagnostics.log("warn", "http.payload_too_large", {
        requestId: request.id,
        route: request.routeOptions.url ?? "unmatched",
      });
      return reply
        .code(413)
        .send({ error: "payload-too-large", requestId: request.id });
    }
    diagnostics.error("http.failed", {
      requestId: request.id,
      route: request.routeOptions.url ?? "unmatched",
      error,
    });
    reply.code(500).send({
      error: request.routeOptions.url?.startsWith("/api/sync")
        ? "sync-operation-failed"
        : "ledger-read-failed",
      requestId: request.id,
    });
  });
  if (webRoot && existsSync(resolve(webRoot, "index.html"))) {
    const staticRoot = resolve(webRoot);
    app.register(fastifyStatic, {
      root: staticRoot,
      preCompressed: true,
      cacheControl: false,
      setHeaders: (reply, path) => {
        const relative = path.slice(staticRoot.length).replaceAll("\\", "/");
        const logical = relative.replace(/\.(?:br|gz)$/, "");
        if (/^\/assets\/.+[-_][A-Za-z0-9_-]{8,}\.(?:js|css)$/.test(logical)) {
          reply.header("Cache-Control", "public, max-age=31536000, immutable");
        } else if (
          logical === "/index.html" ||
          logical === "/offline.html" ||
          logical === "/sw.js" ||
          logical === "/manifest.webmanifest"
        ) {
          reply.header("Cache-Control", "no-cache");
        } else {
          reply.header("Cache-Control", "public, max-age=3600");
        }
      },
    });
    app.setNotFoundHandler((request, reply) =>
      request.url.startsWith("/api/")
        ? reply.code(404).send({ error: "not-found" })
        : reply.sendFile("index.html"),
    );
  }
  return app;
}
