import { Database } from "bun:sqlite";
import {
  DATABASE_BASELINE_REVISION,
  assertReadableSchema,
  migrateSchema,
} from "./schema";
import Decimal from "decimal.js";
import { rollbackAfter } from "./rollback";
import type {
  ReportUsageChanges,
  ReportUsageChangeStream,
  ReportUsageMetric,
} from "./ledger";
import type { LifetimeTotals } from "../shared/ledger-view";

/** LifetimeIndex 只读取事实账本；索引文件是独立的派生数据，不拥有源账本写权限。 */
export interface LifetimeIndexSource {
  readonly db: Database;
  revision(): number;
  reportUsageMetrics(): ReportUsageMetric[];
  reportUsageChangeState(): Pick<
    ReportUsageChanges,
    "tracked" | "lastSequence"
  >;
  reportUsageChanges(afterSequence: number): ReportUsageChanges;
  /** 流必须在来源事务结束前耗尽；旧来源可继续使用数组接口。 */
  reportUsageChangeStream?(afterSequence: number): ReportUsageChangeStream;
  reportUsageMetricStream?(): Iterable<ReportUsageMetric>;
  /** 变更日志现存的最小序号；游标落在它之前说明需要的变更已被清理。 */
  reportUsageChangeFloor?(): number | null;
}

/** ensure 的源状态；dataVersion 只用于当前连接内快速跳过稳定读，不会落盘。 */
export interface LifetimeIndexEnsureOptions {
  identity: string;
  stamp: string;
  dataVersion?: string | number;
}

export interface LifetimeIndexOptions {
  priceBookKey: string;
}

interface MutableAmount {
  value: Decimal;
  known: number;
}

interface MutableNumber {
  value: number;
  known: number;
}

interface MutableTotals {
  count: number;
  from: string | null;
  to: string | null;
  input: MutableNumber;
  cacheRead: MutableNumber;
  cacheWrite: MutableNumber;
  output: MutableNumber;
  tokenTotal: MutableNumber;
  incompleteTokenRows: number;
  usd: MutableAmount;
  boundsDirty: boolean;
}

interface MutableState {
  identity: string;
  stamp: string;
  sourceRevision: number;
  checkpoint: number;
  tracked: boolean;
  totals: MutableTotals;
}

interface StateRow {
  source_identity: string;
  source_stamp: string;
  source_revision: number;
  checkpoint: number;
  tracked: number;
  count: number;
  from_at: string | null;
  to_at: string | null;
  input_total: number;
  input_known: number;
  cache_read_total: number;
  cache_read_known: number;
  cache_write_total: number;
  cache_write_known: number;
  output_total: number;
  output_known: number;
  token_total: number;
  token_total_known: number;
  incomplete_token_rows: number;
  usd_total: string;
  usd_known: number;
}

interface IndexMetricRow {
  source_id: string;
  external_id: string;
  occurred_at: string;
  input: number | null;
  cache_read: number | null;
  cache_write: number | null;
  output: number | null;
  usd: string | null;
}

interface SourceObservation {
  revision: number;
  changeState: Pick<ReportUsageChanges, "tracked" | "lastSequence">;
  changes: ReportUsageChangeStream | null;
  resetRequired: boolean;
}

function emptyNumber(): MutableNumber {
  return { value: 0, known: 0 };
}

function emptyAmount(): MutableAmount {
  return { value: new Decimal(0), known: 0 };
}

function emptyTotals(): MutableTotals {
  return {
    count: 0,
    from: null,
    to: null,
    input: emptyNumber(),
    cacheRead: emptyNumber(),
    cacheWrite: emptyNumber(),
    output: emptyNumber(),
    tokenTotal: emptyNumber(),
    incompleteTokenRows: 0,
    usd: emptyAmount(),
    boundsDirty: false,
  };
}

function cloneNumber(value: MutableNumber): MutableNumber {
  return { value: value.value, known: value.known };
}

function cloneAmount(value: MutableAmount): MutableAmount {
  return { value: new Decimal(value.value), known: value.known };
}

function cloneTotals(value: MutableTotals): MutableTotals {
  return {
    count: value.count,
    from: value.from,
    to: value.to,
    input: cloneNumber(value.input),
    cacheRead: cloneNumber(value.cacheRead),
    cacheWrite: cloneNumber(value.cacheWrite),
    output: cloneNumber(value.output),
    tokenTotal: cloneNumber(value.tokenTotal),
    incompleteTokenRows: value.incompleteTokenRows,
    usd: cloneAmount(value.usd),
    boundsDirty: value.boundsDirty,
  };
}

function cloneState(value: MutableState): MutableState {
  return {
    identity: value.identity,
    stamp: value.stamp,
    sourceRevision: value.sourceRevision,
    checkpoint: value.checkpoint,
    tracked: value.tracked,
    totals: cloneTotals(value.totals),
  };
}

function addNumber(
  target: MutableNumber,
  value: number | null,
  direction: 1 | -1,
) {
  if (value === null || !Number.isFinite(value)) return;
  target.value += direction * value;
  target.known += direction;
}

function addAmount(
  target: MutableAmount,
  value: string | null,
  direction: 1 | -1,
) {
  if (value === null) return;
  target.value = target.value.add(
    new Decimal(value).mul(direction === 1 ? 1 : -1),
  );
  target.known += direction;
}

function metricFromRow(row: IndexMetricRow): ReportUsageMetric {
  return {
    sourceId: row.source_id,
    externalId: row.external_id,
    occurredAt: row.occurred_at,
    input: row.input,
    cacheRead: row.cache_read,
    cacheWrite: row.cache_write,
    output: row.output,
    usd: row.usd,
  };
}

function addMetric(totals: MutableTotals, metric: ReportUsageMetric) {
  totals.count += 1;
  if (totals.from === null || metric.occurredAt < totals.from)
    totals.from = metric.occurredAt;
  if (totals.to === null || metric.occurredAt > totals.to)
    totals.to = metric.occurredAt;
  addNumber(totals.input, metric.input, 1);
  addNumber(totals.cacheRead, metric.cacheRead, 1);
  addNumber(totals.cacheWrite, metric.cacheWrite, 1);
  addNumber(totals.output, metric.output, 1);

  const tokenValues = [
    metric.input,
    metric.cacheRead,
    metric.cacheWrite,
    metric.output,
  ];
  const knownTokens = tokenValues.filter(
    (value): value is number => value !== null && Number.isFinite(value),
  );
  if (knownTokens.length) {
    totals.tokenTotal.known += 1;
    totals.tokenTotal.value += knownTokens.reduce(
      (total, value) => total + value,
      0,
    );
  }
  if (knownTokens.length !== tokenValues.length)
    totals.incompleteTokenRows += 1;

  addAmount(totals.usd, metric.usd, 1);
}

function removeMetric(totals: MutableTotals, metric: ReportUsageMetric) {
  totals.count -= 1;
  if (metric.occurredAt === totals.from || metric.occurredAt === totals.to)
    totals.boundsDirty = true;
  addNumber(totals.input, metric.input, -1);
  addNumber(totals.cacheRead, metric.cacheRead, -1);
  addNumber(totals.cacheWrite, metric.cacheWrite, -1);
  addNumber(totals.output, metric.output, -1);

  const tokenValues = [
    metric.input,
    metric.cacheRead,
    metric.cacheWrite,
    metric.output,
  ];
  const knownTokens = tokenValues.filter(
    (value): value is number => value !== null && Number.isFinite(value),
  );
  if (knownTokens.length) {
    totals.tokenTotal.known -= 1;
    totals.tokenTotal.value -= knownTokens.reduce(
      (total, value) => total + value,
      0,
    );
  }
  if (knownTokens.length !== tokenValues.length)
    totals.incompleteTokenRows -= 1;

  addAmount(totals.usd, metric.usd, -1);
}

function stateFromRow(row: StateRow): MutableState {
  return {
    identity: row.source_identity,
    stamp: row.source_stamp,
    sourceRevision: row.source_revision,
    checkpoint: row.checkpoint,
    tracked: row.tracked !== 0,
    totals: {
      count: row.count,
      from: row.from_at,
      to: row.to_at,
      input: { value: row.input_total, known: row.input_known },
      cacheRead: {
        value: row.cache_read_total,
        known: row.cache_read_known,
      },
      cacheWrite: {
        value: row.cache_write_total,
        known: row.cache_write_known,
      },
      output: { value: row.output_total, known: row.output_known },
      tokenTotal: {
        value: row.token_total,
        known: row.token_total_known,
      },
      incompleteTokenRows: row.incomplete_token_rows,
      usd: {
        value: new Decimal(row.usd_total),
        known: row.usd_known,
      },
      boundsDirty: false,
    },
  };
}

/** 持久化全历史 primitive 指标；索引数据与源账本分离，冷启动不再扫描全量事实。 */
export class LifetimeIndex {
  readonly db: Database;
  private state: MutableState | undefined;
  private lastDataVersion: string | undefined;

  constructor(
    path: string,
    private readonly source: LifetimeIndexSource,
    private readonly options: LifetimeIndexOptions,
  ) {
    if (!options.priceBookKey)
      throw new Error("Lifetime index price book key is required");
    this.db = new Database(path, { create: true, strict: true });
    assertReadableSchema(this.db, "lifetime");
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;");
    const createTables = (db: Database) =>
      db.exec(`
      CREATE TABLE IF NOT EXISTS lifetime_index_state (
        price_book_key TEXT PRIMARY KEY,
        source_identity TEXT NOT NULL,
        source_stamp TEXT NOT NULL,
        source_revision INTEGER NOT NULL,
        checkpoint INTEGER NOT NULL,
        tracked INTEGER NOT NULL CHECK (tracked IN (0, 1)),
        count INTEGER NOT NULL,
        from_at TEXT,
        to_at TEXT,
        input_total REAL NOT NULL,
        input_known INTEGER NOT NULL,
        cache_read_total REAL NOT NULL,
        cache_read_known INTEGER NOT NULL,
        cache_write_total REAL NOT NULL,
        cache_write_known INTEGER NOT NULL,
        output_total REAL NOT NULL,
        output_known INTEGER NOT NULL,
        token_total REAL NOT NULL,
        token_total_known INTEGER NOT NULL,
        incomplete_token_rows INTEGER NOT NULL,
        usd_total TEXT NOT NULL,
        usd_known INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS lifetime_index_rows (
        price_book_key TEXT NOT NULL,
        source_id TEXT NOT NULL,
        external_id TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        input REAL,
        cache_read REAL,
        cache_write REAL,
        output REAL,
        usd TEXT,
        PRIMARY KEY (price_book_key, source_id, external_id)
      );
      CREATE INDEX IF NOT EXISTS lifetime_index_rows_time
        ON lifetime_index_rows(price_book_key, occurred_at);
    `);
    migrateSchema(this.db, "lifetime", [
      {
        revision: DATABASE_BASELINE_REVISION,
        downRevision: null,
        apply: createTables,
      },
    ]);
    // 旧版多口径/Credits 缓存表结构直接重建（派生缓存无事实损失）。
    const columns = new Set(
      this.db
        .query<{ name: string }, []>("PRAGMA table_info(lifetime_index_state)")
        .all()
        .map((row) => row.name),
    );
    if (!columns.has("usd_total")) {
      this.db.transaction(() => {
        this.db.exec(
          "DROP TABLE IF EXISTS lifetime_index_state; DROP TABLE IF EXISTS lifetime_index_rows;",
        );
        createTables(this.db);
      })();
    }
  }

  /**
   * 以 sequence 与 revision 消费变更日志；无日志源比较每次调用传入的 identity/stamp。
   * dataVersion 只在当前 worker 连接内生效，不能成为持久化命中条件。
   */
  ensure(sourceState: LifetimeIndexEnsureOptions): boolean {
    return this.source.db.transaction(() => this.ensureSnapshot(sourceState))();
  }

  private ensureSnapshot(sourceState: LifetimeIndexEnsureOptions): boolean {
    if (!sourceState.identity)
      throw new Error("Lifetime index source identity is required");
    if (!sourceState.stamp)
      throw new Error("Lifetime index source stamp is required");
    const dataVersion =
      sourceState.dataVersion === undefined
        ? undefined
        : String(sourceState.dataVersion);
    const previousDataVersion = this.lastDataVersion;

    const current = this.loadState();
    if (!current || current.identity !== sourceState.identity)
      return this.complete(dataVersion, this.rebuild(sourceState));

    if (!current.tracked) {
      if (current.stamp === sourceState.stamp)
        return this.complete(dataVersion, false);
      return this.complete(dataVersion, this.rebuild(sourceState));
    }

    if (
      dataVersion !== undefined &&
      previousDataVersion !== undefined &&
      dataVersion === previousDataVersion
    ) {
      const revision = this.source.revision();
      if (revision === current.sourceRevision)
        return this.complete(dataVersion, false);
    }

    const observation = this.observeTracked(current);
    if (
      observation.resetRequired ||
      !observation.changeState.tracked ||
      observation.changes?.tracked === false
    )
      return this.complete(dataVersion, this.rebuild(sourceState));
    if (!observation.changes) {
      if (
        current.stamp !== sourceState.stamp ||
        current.sourceRevision !== observation.revision
      ) {
        const next = cloneState(current);
        next.identity = sourceState.identity;
        next.stamp = sourceState.stamp;
        next.sourceRevision = observation.revision;
        // 检查点仍代表上次实际用量进度；额度和状态刷新仅更新连接内的观察值。
        this.state = next;
      }
      return this.complete(dataVersion, false);
    }

    const next = cloneState(current);
    let changed = false;
    this.db.transaction(() => {
      changed = this.applyChanges(next, observation.changes!.changes);
      next.identity = sourceState.identity;
      next.stamp = sourceState.stamp;
      next.sourceRevision = observation.revision;
      next.checkpoint = observation.changes!.lastSequence;
      next.tracked = true;
      this.writeState(next);
    })();
    this.state = next;
    return this.complete(dataVersion, changed);
  }

  /**
   * 当前价格表已提交的消费水位；索引尚未建立或来源不使用变更日志时返回 null。
   * 只有两个派生索引都给出水位时，调用方才清理它们都消费过的变更记录。
   */
  committedCheckpoint(): number | null {
    const state = this.loadState();
    return state?.tracked ? state.checkpoint : null;
  }

  /** 返回与现有 API 相同的全历史累计契约；金额只有存在已知行时才返回字符串。 */
  /**
   * transitional 用于后台重建期间：当前价格表尚无累计值时，读取文件中已有的其他价格表
   * 版本，调用方负责把结果标记为过渡结果。
   */
  value(
    asOf: string,
    options: { transitional?: boolean } = {},
  ): LifetimeTotals {
    const state =
      this.loadState() ??
      (options.transitional ? this.loadAnyState() : undefined);
    if (!state) throw new Error("Lifetime index has not been built");
    const totals = state.totals;
    return {
      asOf,
      from: totals.from,
      to: totals.to,
      count: totals.count,
      tokens: {
        input: this.knownNumber(totals.input),
        cacheRead: this.knownNumber(totals.cacheRead),
        cacheWrite: this.knownNumber(totals.cacheWrite),
        output: this.knownNumber(totals.output),
        total: this.knownNumber(totals.tokenTotal),
        incomplete: totals.incompleteTokenRows,
      },
      usd: this.knownAmount(totals.usd),
      incomplete: {
        usd: totals.count - totals.usd.known,
      },
      priceVersion: this.options.priceBookKey,
    };
  }

  close() {
    this.db.close();
  }

  /**
   * 在一个最终回滚的事务里运行 fn；fn 内 ensure 写入的行与连接内的累计状态都在返回后
   * 还原，之后的 ensure 仍会把这些变更真正提交。
   */
  rollbackAfter<T>(fn: () => T): T {
    const { state, lastDataVersion } = this;
    try {
      return rollbackAfter(this.db, fn);
    } finally {
      this.state = state;
      this.lastDataVersion = lastDataVersion;
    }
  }

  private complete(dataVersion: string | undefined, changed: boolean) {
    this.lastDataVersion = dataVersion;
    return changed;
  }

  private loadState(): MutableState | undefined {
    if (this.state) return this.state;
    const row = this.db
      .query<StateRow, [string]>(
        `SELECT source_identity, source_revision, checkpoint, tracked,
                count, from_at, to_at,
                source_stamp,
                input_total, input_known,
                cache_read_total, cache_read_known,
                cache_write_total, cache_write_known,
                output_total, output_known,
                token_total, token_total_known, incomplete_token_rows,
                usd_total, usd_known
           FROM lifetime_index_state
          WHERE price_book_key=?`,
      )
      .get(this.options.priceBookKey);
    if (!row) return undefined;
    this.state = stateFromRow(row);
    return this.state;
  }

  /** 最近写入的价格表版本；当前版本尚未建成时即旧版本。 */
  latestPriceBookKey(): string | null {
    return (
      this.db
        .query<{ price_book_key: string }, []>(
          "SELECT price_book_key FROM lifetime_index_state ORDER BY rowid DESC LIMIT 1",
        )
        .get()?.price_book_key ?? null
    );
  }

  private loadAnyState(): MutableState | undefined {
    const row = this.db
      .query<StateRow, []>(
        `SELECT source_identity, source_revision, checkpoint, tracked,
                count, from_at, to_at,
                source_stamp,
                input_total, input_known,
                cache_read_total, cache_read_known,
                cache_write_total, cache_write_known,
                output_total, output_known,
                token_total, token_total_known, incomplete_token_rows,
                usd_total, usd_known
           FROM lifetime_index_state
          ORDER BY rowid DESC LIMIT 1`,
      )
      .get();
    return row ? stateFromRow(row) : undefined;
  }

  private observeTracked(state: MutableState): SourceObservation {
    return this.source.db.transaction(() => {
      const revision = this.source.revision();
      const changeState = this.source.reportUsageChangeState();
      if (!changeState.tracked) {
        return {
          revision,
          changeState,
          changes: null,
          resetRequired: true,
        };
      }
      if (changeState.lastSequence < state.checkpoint) {
        return {
          revision,
          changeState,
          changes: null,
          resetRequired: true,
        };
      }
      // 变更日志可能已被清理。检查点等于“现存最小序号 - 1”时下一条正好还在，
      // 更早则说明游标与现存记录之间缺了一段，只能全量重建而不能静默跳过。
      const floor = this.source.reportUsageChangeFloor?.() ?? null;
      if (floor !== null && state.checkpoint < floor - 1) {
        return {
          revision,
          changeState,
          changes: null,
          resetRequired: true,
        };
      }
      if (changeState.lastSequence === state.checkpoint) {
        return {
          revision,
          changeState,
          changes: null,
          resetRequired: false,
        };
      }
      const changes =
        this.source.reportUsageChangeStream?.(state.checkpoint) ??
        this.source.reportUsageChanges(state.checkpoint);
      return {
        revision,
        changeState,
        changes,
        resetRequired: changes.lastSequence < state.checkpoint,
      };
    })();
  }

  private rebuild(sourceState: LifetimeIndexEnsureOptions): boolean {
    const built = this.source.db.transaction(() => ({
      revision: this.source.revision(),
      metrics:
        this.source.reportUsageMetricStream?.() ??
        this.source.reportUsageMetrics(),
      changeState: this.source.reportUsageChangeState(),
    }))();
    const next: MutableState = {
      identity: sourceState.identity,
      stamp: sourceState.stamp,
      sourceRevision: built.revision,
      checkpoint: built.changeState.lastSequence,
      tracked: built.changeState.tracked,
      totals: emptyTotals(),
    };
    this.db.transaction(() => {
      this.db
        .query("DELETE FROM lifetime_index_rows WHERE price_book_key=?")
        .run(this.options.priceBookKey);
      for (const metric of built.metrics) {
        addMetric(next.totals, metric);
        this.insertMetric(metric);
      }
      this.writeState(next);
    })();
    this.state = next;
    return true;
  }

  private applyChanges(
    state: MutableState,
    changes: ReportUsageChangeStream["changes"],
  ) {
    const select = this.db.query<IndexMetricRow, [string, string, string]>(
      `SELECT source_id, external_id, occurred_at,
              input, cache_read, cache_write, output,
              usd
         FROM lifetime_index_rows
        WHERE price_book_key=? AND source_id=? AND external_id=?`,
    );
    const remove = this.db.query(
      `DELETE FROM lifetime_index_rows
        WHERE price_book_key=? AND source_id=? AND external_id=?`,
    );
    let observed = false;
    for (const change of changes) {
      observed = true;
      const previous = select.get(
        this.options.priceBookKey,
        change.sourceId,
        change.externalId,
      );
      // 来源回扫可能只补充明细；累计指标相同时保留行和总量，仅推进外层检查点。
      if (previous && change.metric) {
        const priorMetric = metricFromRow(previous);
        if (
          Object.entries(change.metric).every(
            ([key, value]) =>
              priorMetric[key as keyof ReportUsageMetric] === value,
          )
        )
          continue;
      }
      if (!previous && !change.metric) continue;
      if (previous) removeMetric(state.totals, metricFromRow(previous));
      remove.run(this.options.priceBookKey, change.sourceId, change.externalId);
      if (change.metric) {
        addMetric(state.totals, change.metric);
        this.insertMetric(change.metric);
      }
    }
    // 新增和内部修订不会收缩时间范围；仅删除或替换边界记录时需要重新定位。
    if (state.totals.boundsDirty) this.refreshBounds(state.totals);
    return observed;
  }

  private insertMetric(metric: ReportUsageMetric) {
    this.db
      .query(
        `INSERT INTO lifetime_index_rows (
           price_book_key, source_id, external_id, occurred_at,
           input, cache_read, cache_write, output,
           usd
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        this.options.priceBookKey,
        metric.sourceId,
        metric.externalId,
        metric.occurredAt,
        metric.input,
        metric.cacheRead,
        metric.cacheWrite,
        metric.output,
        metric.usd,
      );
  }

  private refreshBounds(totals: MutableTotals) {
    const bounds = this.db
      .query<
        { from_at: string | null; to_at: string | null },
        [string, string]
      >(
        // MIN/MAX 同列合并查询会扫描整段索引；两个首尾定位分别只读一行。
        `SELECT
          (SELECT occurred_at FROM lifetime_index_rows WHERE price_book_key=?
           ORDER BY occurred_at ASC LIMIT 1) AS from_at,
          (SELECT occurred_at FROM lifetime_index_rows WHERE price_book_key=?
           ORDER BY occurred_at DESC LIMIT 1) AS to_at`,
      )
      .get(this.options.priceBookKey, this.options.priceBookKey);
    totals.from = bounds?.from_at ?? null;
    totals.to = bounds?.to_at ?? null;
    totals.boundsDirty = false;
  }

  private writeState(state: MutableState) {
    const totals = state.totals;
    this.db
      .query(
        `INSERT INTO lifetime_index_state (
           price_book_key, source_identity, source_stamp, source_revision, checkpoint, tracked,
           count, from_at, to_at,
           input_total, input_known,
           cache_read_total, cache_read_known,
           cache_write_total, cache_write_known,
           output_total, output_known,
           token_total, token_total_known, incomplete_token_rows,
           usd_total, usd_known
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(price_book_key) DO UPDATE SET
           source_identity=excluded.source_identity,
           source_stamp=excluded.source_stamp,
           source_revision=excluded.source_revision,
           checkpoint=excluded.checkpoint,
           tracked=excluded.tracked,
           count=excluded.count,
           from_at=excluded.from_at,
           to_at=excluded.to_at,
           input_total=excluded.input_total,
           input_known=excluded.input_known,
           cache_read_total=excluded.cache_read_total,
           cache_read_known=excluded.cache_read_known,
           cache_write_total=excluded.cache_write_total,
           cache_write_known=excluded.cache_write_known,
           output_total=excluded.output_total,
           output_known=excluded.output_known,
           token_total=excluded.token_total,
           token_total_known=excluded.token_total_known,
           incomplete_token_rows=excluded.incomplete_token_rows,
           usd_total=excluded.usd_total,
           usd_known=excluded.usd_known`,
      )
      .run(
        this.options.priceBookKey,
        state.identity,
        state.stamp,
        state.sourceRevision,
        state.checkpoint,
        state.tracked ? 1 : 0,
        totals.count,
        totals.from,
        totals.to,
        totals.input.value,
        totals.input.known,
        totals.cacheRead.value,
        totals.cacheRead.known,
        totals.cacheWrite.value,
        totals.cacheWrite.known,
        totals.output.value,
        totals.output.known,
        totals.tokenTotal.value,
        totals.tokenTotal.known,
        totals.incompleteTokenRows,
        totals.usd.value.toString(),
        totals.usd.known,
      );
  }

  private knownNumber(value: MutableNumber) {
    return value.known ? value.value : null;
  }

  private knownAmount(value: MutableAmount) {
    return value.known ? value.value.toString() : null;
  }
}
