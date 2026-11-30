import { lazy, Suspense, useEffect, useMemo } from "react";
import { Menu as ActionMenu } from "@base-ui/react/menu";
import { preferenceSchemas, usePreference } from "../lib/preferences";
import {
  flexRender,
  createPaginatedRowModel,
  createSortedRowModel,
  rowPaginationFeature,
  rowSortingFeature,
  sortFn_alphanumeric,
  sortFn_basic,
  tableFeatures,
  useTable,
  type ColumnDef,
  type SortingState,
} from "@tanstack/react-table";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ChevronLeft,
  ChevronRight,
  Check,
  SlidersHorizontal,
} from "lucide-react";
import type { LedgerAccount } from "../../shared/report";
import {
  aggregateReport,
  amount,
  cacheHitRate,
  compact,
  formatLatencyMs,
  formatPercent,
  formatTps,
  localTime,
  modelLabel,
  modelColor,
  numericAmount,
  performanceAvgDurationMs,
  performanceAvgFirstTokenMs,
  performanceTps,
  type ReportDimension,
  type ReportPerformance,
} from "../lib/report";

export { cacheHitRate };
import { Button } from "./ui/button";
import { Segmented } from "./Segmented";
import "./mobile-data.css";

const PerformanceChart = lazy(() =>
  import("./PerformanceChart").then((m) => ({ default: m.PerformanceChart })),
);

export type ReportMode = "usage" | "performance";

const reportModes = [
  { value: "usage", label: "用量与费用" },
  { value: "performance", label: "响应性能" },
] as const;

const dimensions = [
  { value: "hour", label: "小时" },
  { value: "day", label: "天" },
  { value: "week", label: "自然周" },
  { value: "model", label: "模型" },
  { value: "account", label: "账户" },
] as const;
const usageSortOptions = [
  { value: "key", label: "分组" },
  { value: "tokens", label: "总 Tokens" },
  { value: "input", label: "输入" },
  { value: "cacheRead", label: "缓存读取" },
  { value: "cacheWrite", label: "缓存写入" },
  { value: "output", label: "输出" },
  { value: "cacheRate", label: "缓存命中率" },
  { value: "requests", label: "请求数" },
  { value: "usd", label: "费用" },
] as const;
const performanceSortOptions = [
  { value: "key", label: "分组" },
  { value: "requests", label: "请求数" },
  { value: "perfSamples", label: "有效样本" },
  { value: "avgFirstTokenMs", label: "平均首字延迟" },
  { value: "avgDurationMs", label: "平均总耗时" },
  { value: "tps", label: "生成速度" },
] as const;
const features = tableFeatures({
  rowSortingFeature,
  rowPaginationFeature,
  sortedRowModel: createSortedRowModel(),
  paginatedRowModel: createPaginatedRowModel(),
  sortFns: { alphanumeric: sortFn_alphanumeric, basic: sortFn_basic },
});
type Row = ReturnType<typeof aggregateReport>[number];

function emptyPerformance(): ReportPerformance {
  return {
    durationKnown: 0,
    durationSumMs: 0,
    firstTokenKnown: 0,
    firstTokenSumMs: 0,
    tpsKnown: 0,
    tpsOutputSum: 0,
    tpsDurationSumMs: 0,
  };
}

function rowPerformance(row: Row): ReportPerformance {
  return row.performance ?? emptyPerformance();
}

function hasPerformanceData(row: Row): boolean {
  const perf = rowPerformance(row);
  return (
    performanceAvgFirstTokenMs(perf) !== null ||
    performanceAvgDurationMs(perf) !== null ||
    performanceTps(perf) !== null
  );
}

function performanceSamplesText(perf: ReportPerformance, requests: number) {
  if (perf.durationKnown <= 0) return "N/A";
  return perf.durationKnown < requests
    ? `${perf.durationKnown.toLocaleString()} / ${requests.toLocaleString()}`
    : perf.durationKnown.toLocaleString();
}

/** 合计沿用各列的未知语义：整列都未知才显示 N/A，金额保留已知部分，性能按总样本加权。 */
function totalRow(data: Row[]) {
  const sum = (values: (number | null)[]) =>
    values.some((value) => value !== null)
      ? values.reduce<number>((total, value) => total + (value ?? 0), 0)
      : null;
  const performance = data.reduce<ReportPerformance>((acc, row) => {
    const p = rowPerformance(row);
    acc.durationKnown += p.durationKnown;
    acc.durationSumMs += p.durationSumMs;
    acc.firstTokenKnown += p.firstTokenKnown;
    acc.firstTokenSumMs += p.firstTokenSumMs;
    acc.tpsKnown += p.tpsKnown;
    acc.tpsOutputSum += p.tpsOutputSum;
    acc.tpsDurationSumMs += p.tpsDurationSumMs;
    return acc;
  }, emptyPerformance());
  return {
    tokens: sum(data.map((row) => row.tokens)),
    input: sum(data.map((row) => row.input)),
    cacheRead: sum(data.map((row) => row.cacheRead)),
    cacheWrite: sum(data.map((row) => row.cacheWrite)),
    output: sum(data.map((row) => row.output)),
    requests: data.reduce((total, row) => total + row.requests, 0),
    usd: sum(data.map((row) => numericAmount(row.usd))),
    performance,
  };
}

function reportRowLabel(
  key: string,
  dimension: ReportDimension,
  accounts: LedgerAccount[],
) {
  if (dimension === "model") return modelLabel(key);
  if (dimension === "account")
    return accounts.find((account) => account.id === key)?.name ?? key;
  return localTime(key, {
    year: "numeric",
    ...(dimension === "hour"
      ? { hour: "2-digit", minute: "2-digit", hour12: false }
      : {}),
  });
}

/** 汇总表只呈现分组结果；逐次记录保留在独立的请求明细视图。 */
export function ReportTable({
  data,
  count,
  accounts,
  dimension,
  onDimension,
  mode: controlledMode,
  onMode: onControlledMode,
}: {
  data: Row[];
  count: number;
  accounts: LedgerAccount[];
  dimension: ReportDimension;
  onDimension: (dimension: ReportDimension) => void;
  mode?: ReportMode;
  onMode?: (mode: ReportMode) => void;
}) {
  const [storedMode, setStoredMode] = usePreference<ReportMode>(
    "report-mode",
    preferenceSchemas.reportMode,
    "usage",
  );
  const mode = controlledMode ?? storedMode;
  const setMode = onControlledMode ?? setStoredMode;
  const [sorting, setSorting] = usePreference<SortingState>(
    "report-sort",
    preferenceSchemas.reportSort,
    [{ id: "key", desc: false }],
  );
  const label = dimensions.find((item) => item.value === dimension)!.label;
  const usageColumns: ColumnDef<typeof features, Row>[] = [
    {
      accessorKey: "key",
      header: label,
      cell: (info) =>
        reportRowLabel(info.getValue<string>(), dimension, accounts),
    },
    {
      accessorKey: "tokens",
      header: "总 Tokens",
      cell: (info) => compact(info.getValue<number | null>()),
    },
    {
      accessorKey: "input",
      header: "输入",
      cell: (info) => compact(info.getValue<number | null>()),
    },
    {
      accessorKey: "cacheRead",
      header: "缓存读取",
      cell: (info) => (
        <span className="cache-text">
          {compact(info.getValue<number | null>())}
        </span>
      ),
    },
    {
      accessorKey: "cacheWrite",
      header: "缓存写入",
      cell: (info) => compact(info.getValue<number | null>()),
    },
    {
      accessorKey: "output",
      header: "输出",
      cell: (info) => compact(info.getValue<number | null>()),
    },
    {
      id: "cacheRate",
      accessorFn: (row) => cacheHitRate(row),
      header: "缓存命中率",
      cell: (info) => formatPercent(info.getValue<number | null>()),
    },
    {
      accessorKey: "requests",
      header: "请求数",
      cell: (info) => info.getValue<number>().toLocaleString(),
    },
    {
      id: "usd",
      accessorFn: (row) => numericAmount(row.usd),
      header: "费用",
      cell: (info) => (
        <strong>{amount(info.getValue<number | null>(), "usd")}</strong>
      ),
    },
  ];
  const performanceColumns: ColumnDef<typeof features, Row>[] = [
    {
      accessorKey: "key",
      header: label,
      cell: (info) =>
        reportRowLabel(info.getValue<string>(), dimension, accounts),
    },
    {
      accessorKey: "requests",
      header: "请求数",
      cell: (info) => info.getValue<number>().toLocaleString(),
    },
    {
      id: "perfSamples",
      accessorFn: (row) => rowPerformance(row).durationKnown,
      header: "有效样本",
      cell: (info) =>
        performanceSamplesText(
          rowPerformance(info.row.original),
          info.row.original.requests,
        ),
    },
    {
      id: "avgFirstTokenMs",
      accessorFn: (row) => performanceAvgFirstTokenMs(rowPerformance(row)),
      header: "平均首字延迟",
      cell: (info) => formatLatencyMs(info.getValue<number | null>()),
    },
    {
      id: "avgDurationMs",
      accessorFn: (row) => performanceAvgDurationMs(rowPerformance(row)),
      header: "平均总耗时",
      cell: (info) => formatLatencyMs(info.getValue<number | null>()),
    },
    {
      id: "tps",
      accessorFn: (row) => performanceTps(rowPerformance(row)),
      header: "生成速度",
      cell: (info) => (
        <strong>{formatTps(info.getValue<number | null>())}</strong>
      ),
    },
  ];
  const columns = mode === "performance" ? performanceColumns : usageColumns;
  const activeSortOptions =
    mode === "performance" ? performanceSortOptions : usageSortOptions;
  const allowedSortIds = new Set<string>(
    activeSortOptions.map((option) => option.value),
  );
  const effectiveSorting: SortingState =
    sorting[0] && allowedSortIds.has(sorting[0].id)
      ? sorting
      : [{ id: "key", desc: false }];
  const visibleData = useMemo(
    () => (mode === "performance" ? data.filter(hasPerformanceData) : data),
    [data, mode],
  );
  const visibleCount =
    mode === "performance"
      ? visibleData.reduce((total, row) => total + row.requests, 0)
      : count;
  const table = useTable({
    features,
    data: visibleData,
    columns,
    state: { sorting: effectiveSorting },
    onSortingChange: setSorting,
    initialState: { pagination: { pageIndex: 0, pageSize: 12 } },
  });
  useEffect(() => {
    table.setPageIndex(0);
  }, [visibleData, mode]);
  const activeSorting = effectiveSorting[0] ?? { id: "key", desc: false };
  const mobileReportHeaders =
    mode === "performance"
      ? ([
          { id: "key", label },
          { id: "perfSamples", label: "样本" },
          { id: "avgFirstTokenMs", label: "首字" },
          { id: "tps", label: "速度" },
        ] as const)
      : ([
          { id: "key", label },
          { id: "requests", label: "请求数" },
          { id: "tokens", label: "Tokens" },
          { id: "usd", label: "费用" },
        ] as const);
  return (
    <section
      className="ledger-section report-section"
      aria-label="分组统计报表"
    >
      <div className="section-heading report-heading">
        <div>
          <h2>分组汇总</h2>
          <span className="muted">{visibleCount.toLocaleString()} 次请求</span>
        </div>
        <div className="mobile-data-controls mobile-report-controls">
          <ActionMenu.Root>
            <ActionMenu.Trigger
              className="mobile-data-tool"
              aria-label="汇总选项"
              title="汇总选项"
            >
              <SlidersHorizontal size={18} />
            </ActionMenu.Trigger>
            <ActionMenu.Portal>
              <ActionMenu.Positioner
                className="data-menu-positioner"
                sideOffset={6}
                align="end"
              >
                <ActionMenu.Popup className="data-menu">
                  <ActionMenu.Group>
                    <ActionMenu.GroupLabel>查看指标</ActionMenu.GroupLabel>
                    {reportModes.map((item) => (
                      <ActionMenu.Item
                        key={item.value}
                        onClick={() => setMode(item.value)}
                      >
                        {item.label}
                        {mode === item.value && (
                          <Check size={15} aria-hidden="true" />
                        )}
                      </ActionMenu.Item>
                    ))}
                  </ActionMenu.Group>
                  <ActionMenu.Separator />
                  <ActionMenu.Group>
                    <ActionMenu.GroupLabel>汇总维度</ActionMenu.GroupLabel>
                    {dimensions.map((item) => (
                      <ActionMenu.Item
                        key={item.value}
                        onClick={() => onDimension(item.value)}
                      >
                        {item.label}
                        {dimension === item.value && (
                          <Check size={15} aria-hidden="true" />
                        )}
                      </ActionMenu.Item>
                    ))}
                  </ActionMenu.Group>
                  <ActionMenu.Separator />
                  <ActionMenu.Group>
                    <ActionMenu.GroupLabel>排序字段</ActionMenu.GroupLabel>
                    {activeSortOptions.map((option) => (
                      <ActionMenu.Item
                        key={option.value}
                        onClick={() =>
                          setSorting([
                            { id: option.value, desc: activeSorting.desc },
                          ])
                        }
                      >
                        {option.label}
                        {activeSorting.id === option.value && (
                          <Check size={15} aria-hidden="true" />
                        )}
                      </ActionMenu.Item>
                    ))}
                  </ActionMenu.Group>
                  <ActionMenu.Separator />
                  <ActionMenu.Item
                    onClick={() =>
                      setSorting([
                        { ...activeSorting, desc: !activeSorting.desc },
                      ])
                    }
                  >
                    切换为{activeSorting.desc ? "升序" : "降序"}
                    {activeSorting.desc ? (
                      <ArrowUp size={15} />
                    ) : (
                      <ArrowDown size={15} />
                    )}
                  </ActionMenu.Item>
                </ActionMenu.Popup>
              </ActionMenu.Positioner>
            </ActionMenu.Portal>
          </ActionMenu.Root>
        </div>
        <div className="report-heading-controls">
          <Segmented
            label="汇总视角"
            value={mode}
            onChange={setMode}
            options={[...reportModes]}
          />
          <Segmented
            label="汇总维度"
            value={dimension}
            onChange={onDimension}
            options={[...dimensions]}
          />
        </div>
      </div>
      {dimension === "week" && (
        <p className="muted report-period">周一起始，首尾周按所选范围统计</p>
      )}
      {mode === "performance" && visibleData.length > 0 && (
        <Suspense fallback={<div className="performance-chart-wrap" />}>
          <PerformanceChart
            data={visibleData}
            dimension={dimension}
            accounts={accounts}
          />
        </Suspense>
      )}
      {!visibleData.length ? (
        <div className="empty-state">
          <h3>
            {mode === "performance"
              ? "没有可汇总的响应性能数据"
              : "没有可汇总的用量"}
          </h3>
        </div>
      ) : (
        <>
          <div
            className="table-scroll report-table-scroll"
            role="region"
            aria-label="汇总表格"
            tabIndex={0}
          >
            <table aria-label="汇总结果">
              <thead>
                {table.getHeaderGroups().map((group) => (
                  <tr key={group.id}>
                    {group.headers.map((header) => (
                      <th
                        key={header.id}
                        className={header.id === "key" ? "" : "numeric"}
                        aria-sort={
                          header.column.getIsSorted() === "asc"
                            ? "ascending"
                            : header.column.getIsSorted() === "desc"
                              ? "descending"
                              : "none"
                        }
                      >
                        <button
                          onClick={header.column.getToggleSortingHandler()}
                        >
                          {flexRender(
                            header.column.columnDef.header,
                            header.getContext(),
                          )}
                          {header.column.getIsSorted() === "asc" ? (
                            <ArrowUp size={12} />
                          ) : header.column.getIsSorted() === "desc" ? (
                            <ArrowDown size={12} />
                          ) : (
                            <ArrowUpDown size={11} className="sort-idle" />
                          )}
                        </button>
                      </th>
                    ))}
                  </tr>
                ))}
              </thead>
              <tbody>
                {table.getRowModel().rows.map((row) => (
                  <tr key={row.id}>
                    {row.getAllCells().map((cell) => (
                      <td
                        key={cell.id}
                        className={cell.column.id === "key" ? "" : "numeric"}
                      >
                        {flexRender(
                          cell.column.columnDef.cell,
                          cell.getContext(),
                        )}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
              {visibleData.length > 1 && (
                <tfoot>
                  <tr>
                    {(() => {
                      const totals = totalRow(visibleData);
                      const cells: Record<string, string | null> = {
                        key: "合计",
                        tokens: compact(totals.tokens),
                        input: compact(totals.input),
                        cacheRead: compact(totals.cacheRead),
                        cacheWrite: compact(totals.cacheWrite),
                        output: compact(totals.output),
                        cacheRate: formatPercent(cacheHitRate(totals)),
                        requests: totals.requests.toLocaleString(),
                        usd: amount(totals.usd, "usd"),
                        perfSamples: performanceSamplesText(
                          totals.performance,
                          totals.requests,
                        ),
                        avgFirstTokenMs: formatLatencyMs(
                          performanceAvgFirstTokenMs(totals.performance),
                        ),
                        avgDurationMs: formatLatencyMs(
                          performanceAvgDurationMs(totals.performance),
                        ),
                        tps: formatTps(performanceTps(totals.performance)),
                      };
                      return table.getAllLeafColumns().map((column) =>
                        column.id === "key" ? (
                          <th key={column.id} scope="row">
                            {cells.key}
                          </th>
                        ) : (
                          <td key={column.id} className="numeric">
                            {cells[column.id]}
                          </td>
                        ),
                      );
                    })()}
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
          <div
            className="mobile-report-list"
            role="region"
            aria-label="汇总列表"
            tabIndex={0}
          >
            <div className="mobile-report-columns">
              {mobileReportHeaders.map((header) => {
                const column = table.getColumn(header.id);
                if (!column) return null;
                const direction = column.getIsSorted();
                const directionLabel =
                  direction === "asc"
                    ? "升序"
                    : direction === "desc"
                      ? "降序"
                      : "未排序";
                return (
                  <button
                    key={header.id}
                    type="button"
                    data-sort-direction={direction || "none"}
                    aria-label={`按${header.label}排序，当前${directionLabel}`}
                    onClick={column.getToggleSortingHandler()}
                  >
                    <span>{header.label}</span>
                    {direction === "asc" ? (
                      <ArrowUp size={12} aria-hidden="true" />
                    ) : direction === "desc" ? (
                      <ArrowDown size={12} aria-hidden="true" />
                    ) : (
                      <ArrowUpDown size={12} aria-hidden="true" />
                    )}
                  </button>
                );
              })}
            </div>
            {table.getRowModel().rows.map((row) => {
              const item = row.original;
              const keyLabel = reportRowLabel(item.key, dimension, accounts);
              const perf = rowPerformance(item);
              return (
                <details key={item.key} className="mobile-report-item">
                  <summary>
                    <span className="mobile-report-key">
                      {dimension === "model" && (
                        <i
                          style={{ background: modelColor(item.key) }}
                          aria-hidden="true"
                        />
                      )}
                      <span>{keyLabel}</span>
                    </span>
                    {mode === "performance" ? (
                      <>
                        <span>
                          <span className="sr-only">有效样本 </span>
                          {perf.durationKnown > 0
                            ? perf.durationKnown.toLocaleString()
                            : "N/A"}
                        </span>
                        <span>
                          <span className="sr-only">平均首字延迟 </span>
                          {formatLatencyMs(performanceAvgFirstTokenMs(perf))}
                        </span>
                        <span className="mobile-report-usd">
                          <span className="sr-only">生成速度 </span>
                          <strong>{formatTps(performanceTps(perf))}</strong>
                        </span>
                      </>
                    ) : (
                      <>
                        <span>
                          <span className="sr-only">请求数 </span>
                          {item.requests.toLocaleString()}
                        </span>
                        <span>
                          <span className="sr-only">Tokens </span>
                          {compact(item.tokens)}
                        </span>
                        <span className="mobile-report-usd">
                          <span className="sr-only">费用 </span>
                          <strong>
                            {amount(numericAmount(item.usd), "usd")}
                          </strong>
                        </span>
                      </>
                    )}
                  </summary>
                  <dl className="mobile-report-details">
                    <div>
                      <dt>分组</dt>
                      <dd>{keyLabel}</dd>
                    </div>
                    {mode === "performance" ? (
                      <>
                        <div>
                          <dt>请求数</dt>
                          <dd>{item.requests.toLocaleString()}</dd>
                        </div>
                        <div>
                          <dt>有效样本</dt>
                          <dd>{performanceSamplesText(perf, item.requests)}</dd>
                        </div>
                        <div>
                          <dt>平均首字延迟</dt>
                          <dd>
                            {formatLatencyMs(performanceAvgFirstTokenMs(perf))}
                          </dd>
                        </div>
                        <div>
                          <dt>平均总耗时</dt>
                          <dd>
                            {formatLatencyMs(performanceAvgDurationMs(perf))}
                          </dd>
                        </div>
                        <div>
                          <dt>生成速度</dt>
                          <dd>
                            <strong>{formatTps(performanceTps(perf))}</strong>
                          </dd>
                        </div>
                      </>
                    ) : (
                      <>
                        <div>
                          <dt>总 Tokens</dt>
                          <dd>{compact(item.tokens)}</dd>
                        </div>
                        <div>
                          <dt>输入</dt>
                          <dd>{compact(item.input)}</dd>
                        </div>
                        <div>
                          <dt>缓存读取</dt>
                          <dd className="cache-text">
                            {compact(item.cacheRead)}
                          </dd>
                        </div>
                        <div>
                          <dt>缓存写入</dt>
                          <dd>{compact(item.cacheWrite)}</dd>
                        </div>
                        <div>
                          <dt>输出</dt>
                          <dd>{compact(item.output)}</dd>
                        </div>
                        <div>
                          <dt>缓存命中率</dt>
                          <dd>{formatPercent(cacheHitRate(item))}</dd>
                        </div>
                        <div>
                          <dt>请求数</dt>
                          <dd>{item.requests.toLocaleString()}</dd>
                        </div>
                        <div>
                          <dt>费用</dt>
                          <dd>
                            <strong>
                              {amount(numericAmount(item.usd), "usd")}
                            </strong>
                          </dd>
                        </div>
                      </>
                    )}
                  </dl>
                </details>
              );
            })}
            {visibleData.length > 1 &&
              (() => {
                const totals = totalRow(visibleData);
                return (
                  <div className="mobile-report-total">
                    <span>合计</span>
                    {mode === "performance" ? (
                      <>
                        <span>
                          {totals.performance.durationKnown > 0
                            ? totals.performance.durationKnown.toLocaleString()
                            : "N/A"}
                        </span>
                        <span>
                          {formatLatencyMs(
                            performanceAvgFirstTokenMs(totals.performance),
                          )}
                        </span>
                        <span className="mobile-report-usd">
                          <strong>
                            {formatTps(performanceTps(totals.performance))}
                          </strong>
                        </span>
                      </>
                    ) : (
                      <>
                        <span>{totals.requests.toLocaleString()}</span>
                        <span>{compact(totals.tokens)}</span>
                        <span className="mobile-report-usd">
                          <strong>{amount(totals.usd, "usd")}</strong>
                        </span>
                      </>
                    )}
                  </div>
                );
              })()}
          </div>
          <div className="pagination">
            <span>
              第 {table.state.pagination.pageIndex + 1} / {table.getPageCount()}{" "}
              页
            </span>
            <div>
              <Button
                variant="outline"
                size="icon-sm"
                aria-label="上一页"
                disabled={!table.getCanPreviousPage()}
                onClick={() => table.previousPage()}
              >
                <ChevronLeft size={15} />
              </Button>
              <Button
                variant="outline"
                size="icon-sm"
                aria-label="下一页"
                disabled={!table.getCanNextPage()}
                onClick={() => table.nextPage()}
              >
                <ChevronRight size={15} />
              </Button>
            </div>
          </div>
        </>
      )}
    </section>
  );
}
