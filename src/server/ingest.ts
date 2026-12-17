import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { QuotaFact, SourceAccount, UsageFact } from "../domain/connector";
import {
  INGEST_BATCHES_PATH,
  INGEST_BODY_LIMIT_BYTES,
  INGEST_KEY_PREFIX,
  ingestBatchSchema,
  type IngestBatch,
  type IngestManagedScope,
  type IngestResult,
} from "../shared/ingest";
import type { OtelRequestAccount } from "../shared/otel";
import { z } from "zod";
import {
  COLLECTOR_ACCOUNT_DISPLAY_PATH,
  QUOTA_SUMMARY_PATH,
  type QuotaSummary,
} from "../shared/quota-summary";
import type { IngestKey } from "./config";
import type { DiagnosticsLogger } from "./diagnostics";

export interface IngestTarget {
  keys: readonly IngestKey[];
  save(
    sourceId: string,
    batch: {
      batchId: string;
      collector: { name: string; version: string };
      accounts: SourceAccount[];
      usage: UsageFact[];
      quotas: QuotaFact[];
      managedScopes?: IngestManagedScope[];
    },
  ): void;
  /** OTEL 日志只补充请求归属；未提供时仍接收，但不会改变用量。 */
  saveOtel?(
    sourceId: string,
    records: readonly OtelRequestAccount[],
    receivedAt: string,
  ): { rewritten: number } | void;
}

/** 推送来源没有网关扣费或上游金额，这些字段固定为未知，由本地价格表独立估值。 */
export function ingestToDomain(sourceId: string, batch: IngestBatch) {
  return {
    batchId: batch.batchId,
    collector: batch.collector,
    accounts: batch.accounts.map((account): SourceAccount => ({
      sourceId,
      ...account,
      parentExternalId: account.parentExternalId ?? null,
    })),
    usage: batch.usage.map((usage): UsageFact => ({
      sourceId,
      ...usage,
      upstreamModel: null,
      gatewayCost: null,
      gatewayBilled: null,
      upstreamUsd: null,
    })),
    quotas: batch.quotas.map((quota): QuotaFact => ({
      sourceId,
      externalId: `${quota.accountExternalId}:${quota.window}`,
      ...quota,
    })),
    ...(batch.managedScopes?.length
      ? { managedScopes: batch.managedScopes }
      : {}),
  };
}

/** 只比较摘要；密钥明文不落盘、不进日志。OTEL 日志入口复用同一套鉴权。 */
export function matchIngestKey(
  header: string | undefined,
  keys: readonly IngestKey[],
): IngestKey | null {
  const token = header?.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token.startsWith(INGEST_KEY_PREFIX)) return null;
  const digest = createHash("sha256").update(token).digest();
  return (
    keys.find((key) =>
      timingSafeEqual(digest, Buffer.from(key.sha256, "hex")),
    ) ?? null
  );
}

/**
 * 写入接口只接受推送批次，不提供任何读取能力；密钥决定来源，正文中的 sourceId 只用于核对。
 * 未配置密钥时不注册路由。
 */
export function registerIngestRoutes(
  app: FastifyInstance,
  target: IngestTarget,
  diagnostics: DiagnosticsLogger,
) {
  if (!target.keys.length) return;
  app.post(
    INGEST_BATCHES_PATH,
    { bodyLimit: INGEST_BODY_LIMIT_BYTES },
    async (request, reply) => {
      const key = matchIngestKey(request.headers.authorization, target.keys);
      if (!key) return reply.code(401).send({ error: "invalid ingest key" });
      const parsed = ingestBatchSchema.safeParse(request.body);
      if (!parsed.success)
        return reply.code(400).send({
          error: "invalid ingest batch",
          fields: [
            ...new Set(
              parsed.error.issues.map((issue) => issue.path.join(".")),
            ),
          ].slice(0, 20),
        });
      const batch = parsed.data;
      if (batch.sourceId !== key.sourceId)
        return reply
          .code(403)
          .send({ error: "ingest key is not bound to this source" });
      target.save(key.sourceId, ingestToDomain(key.sourceId, batch));
      diagnostics.info("ingest.accepted", {
        sourceId: key.sourceId,
        batchId: batch.batchId,
        usage: batch.usage.length,
        accounts: batch.accounts.length,
        quotas: batch.quotas.length,
      });
      const result: IngestResult = {
        batchId: batch.batchId,
        accepted: {
          usage: batch.usage.length,
          accounts: batch.accounts.length,
          quotas: batch.quotas.length,
        },
      };
      return result;
    },
  );
}

/**
 * 采集器用同一把写入密钥读取订阅额度摘要，交给本机会话与菜单栏应用；网页数据接口仍只认 GitHub 登录。
 * 报表首次计算期间返回 202，采集器保留上一份摘要；`?refresh=1` 表示手动触发的活跃刷新。
 */
export function registerQuotaSummaryRoute(
  app: FastifyInstance,
  keys: readonly IngestKey[],
  read: (options?: {
    activeRefresh?: boolean;
    sourceId?: string;
  }) => Promise<QuotaSummary>,
) {
  if (!keys.length) return;
  app.get<{ Querystring: { refresh?: string } }>(
    QUOTA_SUMMARY_PATH,
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const key = matchIngestKey(request.headers.authorization, keys);
      if (!key) return reply.code(401).send({ error: "invalid ingest key" });
      const activeRefresh =
        request.query.refresh === "1" || request.query.refresh === "true";
      try {
        return await read({ activeRefresh, sourceId: key.sourceId });
      } catch (error) {
        if (
          (error as { code?: unknown } | null)?.code === "ERR_REPORT_BUILDING"
        )
          return reply.code(202).send({ status: "building" });
        throw error;
      }
    },
  );
}

const collectorAccountDisplayPatchSchema = z
  .object({
    order: z.array(z.string().min(1).max(4096)).optional(),
    grouping: z.boolean().optional(),
  })
  .strict()
  .refine(
    (value) => value.order !== undefined || value.grouping !== undefined,
    { message: "at least one field required" },
  );

/**
 * 原生客户端经由本机采集器使用写入密钥同步账户展示顺序与平台分组偏好，
 * 与网页端共享同一份服务端状态。
 */
export function registerCollectorAccountDisplayRoute(
  app: FastifyInstance,
  keys: readonly IngestKey[],
  target: {
    read: () => { order: string[]; grouping: boolean };
    setOrder?: (order: string[]) => string[];
    setGrouping?: (grouping: boolean) => boolean;
  },
) {
  if (!keys.length) return;
  app.put(COLLECTOR_ACCOUNT_DISPLAY_PATH, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    if (!matchIngestKey(request.headers.authorization, keys))
      return reply.code(401).send({ error: "invalid ingest key" });
    const parsed = collectorAccountDisplayPatchSchema.safeParse(request.body);
    if (!parsed.success)
      return reply.code(400).send({ error: "invalid account display patch" });
    if (parsed.data.order !== undefined) {
      if (!target.setOrder)
        return reply.code(503).send({ error: "account order unsupported" });
      target.setOrder(parsed.data.order);
    }
    if (parsed.data.grouping !== undefined) {
      if (!target.setGrouping)
        return reply.code(503).send({ error: "account grouping unsupported" });
      target.setGrouping(parsed.data.grouping);
    }
    return target.read();
  });
}
