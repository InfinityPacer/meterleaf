import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import type { AttributionIssues } from "../shared/quota-summary";

export const SYNC_STATUS_FILE = "sync-status.json";
export const SYNC_STATUS_SCHEMA_VERSION = 1;

export type SyncStatusOutcome =
  "ok" | "push-failed" | "error" | "config-invalid" | "uninitialized";

/**
 * 每次 sync 退出（含配置无效或推送失败）原子写出的运行态快照。
 * macOS 菜单栏界面只读这份文件与 quota-summary.json，不直接打开 state.sqlite，
 * 避免跨进程 WAL 争用与只读锁冲突。
 */
export interface SyncStatusSnapshot {
  schemaVersion: typeof SYNC_STATUS_SCHEMA_VERSION;
  updatedAt: string;
  outcome: SyncStatusOutcome;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastFailure: string | null;
  configError: string | null;
  quotaSummaryFetchedAt: string | null;
  quotaSummaryIssue: string | null;
  pending: {
    usage: number;
    account: number;
    quota: number;
    otel: number;
    total: number;
  };
  trackedFiles: {
    claude: number;
    codex: number;
    agy: number;
    omp: number;
    total: number;
  };
  lastSources: string | null;
  agyRefreshLines: string[];
  commandCodeStatus: string | null;
  attributionIssues?: AttributionIssues;
}

export function emptyPendingCounts(): SyncStatusSnapshot["pending"] {
  return { usage: 0, account: 0, quota: 0, otel: 0, total: 0 };
}

export function emptyTrackedFiles(): SyncStatusSnapshot["trackedFiles"] {
  return { claude: 0, codex: 0, agy: 0, omp: 0, total: 0 };
}

/** 先写同目录临时文件再改名，权限仅限当前用户，避免读取方读到半份。 */
export function writeSyncStatus(path: string, status: SyncStatusSnapshot) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(status, null, 2)}\n`, {
      mode: 0o600,
    });
    chmodSync(temporary, 0o600);
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

export function readSyncStatus(path: string): SyncStatusSnapshot | null {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<SyncStatusSnapshot>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.schemaVersion !== SYNC_STATUS_SCHEMA_VERSION ||
      typeof parsed.updatedAt !== "string" ||
      typeof parsed.outcome !== "string"
    ) {
      return null;
    }
    return parsed as SyncStatusSnapshot;
  } catch {
    return null;
  }
}
