import type { LedgerView, ViewQuery } from "../shared/ledger-view";
import type { LedgerStore } from "../storage/ledger";
import type { LifetimeIndex } from "../storage/lifetime-index";
import type { ReportInputCache } from "./report-inputs";
import type { ReportProjection } from "./report-projection";
import { indexedSnapshot } from "./snapshot";
import type { SyncStatus } from "./sync";

export interface ReportReadTimings {
  snapshotMs: number;
  aggregateMs: number;
  materializeMs: number;
}

/**
 * 按已就绪的索引计算一次报表结果。调用方负责在账本读取事务内调用并先补齐索引；
 * 结果只取决于账本快照、索引内容与 now，输入缓存只省去重复读取。
 */
export function readReportView(
  sources: {
    store: LedgerStore;
    projection: ReportProjection;
    lifetime: LifetimeIndex;
    inputs: ReportInputCache;
  },
  request: { query: ViewQuery; sync?: SyncStatus },
  now: string,
  transitional: boolean,
): { result: LedgerView; timings: ReportReadTimings } {
  const { store, projection, lifetime, inputs } = sources;
  const started = performance.now();
  // 账本版本未变的连续查询沿用上次读取的输入与固定窗口汇总。
  const sumWindow = projection.index.windowReader();
  const { accounts, quotas, merges, shared } = inputs.read(now);
  const ledger = {
    book: store.book,
    accounts: () => accounts,
    quotas: () => quotas,
    accountMerges: () => merges,
    sharedAccounts: () => shared,
  };
  const sync = request.sync ? { status: () => request.sync! } : null;
  const snapshot = indexedSnapshot(
    ledger,
    sync,
    now,
    sumWindow,
    projection.accountIds(),
  );
  const snapshotMs = performance.now() - started;
  const aggregateStarted = performance.now();
  const prepared = projection.index.prepare(snapshot, request.query);
  const aggregateMs = performance.now() - aggregateStarted;
  const materializeStarted = performance.now();
  const view = projection.index.materialize(prepared, snapshot);
  const result: LedgerView = {
    ...view,
    accounts: view.accounts.map((account) => ({
      ...account,
      lifetime: projection.index.accountLifetime(account.id),
    })),
    lifetimeTotals: lifetime.value(now, { transitional }),
  };
  const materializeMs = performance.now() - materializeStarted;
  return {
    // 版本与输入在同一读取事务内取得，前端据此判断首屏结果是否已包含最新提交。
    result: { ...result, ledgerRevision: store.revision() },
    timings: { snapshotMs, aggregateMs, materializeMs },
  };
}
