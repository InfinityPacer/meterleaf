import { version as appVersion } from "../../package.json";
import { useAccountMerge } from "./lib/use-account-merge";
import { AccountMergeDialog } from "./components/AccountMergeDialog";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  keepPreviousData,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { AlertDialog } from "@base-ui/react/alert-dialog";
import { Menu as ActionMenu } from "@base-ui/react/menu";
import {
  Activity,
  ArrowRight,
  Archive,
  ArchiveRestore,
  Trash2,
  MoreHorizontal,
  PencilLine,
  BadgeCheck,
  BarChart3,
  ChevronDown,
  ChevronUp,
  Coins,
  Database,
  LogIn,
  FileText,
  Info,
  Layers3,
  Menu,
  RefreshCw,
  Search,
  Users,
  Wallet,
  X,
  Zap,
  Home,
} from "lucide-react";
import type {
  AccountWindow,
  AccountLifetime,
  Granularity,
  LedgerAccount,
  LedgerRecord,
  ReportFilter,
  ReportUnit,
} from "../shared/report";
import { createDemoLedger, demoLifetimeTotals } from "./demo/ledger";
import {
  createLedgerView,
  type LedgerView,
  type ReportBuilding,
  type ViewQuery,
} from "../shared/ledger-view";
import { SyncControl } from "./components/SyncControl";
import { FilterSelect } from "./components/FilterSelect";
import { ThemeControl } from "./components/ThemeControl";
import { AccountHeadingActions } from "./components/AccountHeadingActions";
import {
  accountQuotaExhausted,
  creditsBalanceExact,
  estimateAmount,
  estimateDescription,
  formatCreditsBalance,
  hasAccountCredits,
  quotaFillStyle,
  quotaForecastDetailParts,
  quotaLabel,
  quotaPercent,
  quotaState,
  quotaResetMinute,
  showQuotaEstimate,
  accountQuotaWindows,
  hasDetailQuota,
  hasThirdPartyPool,
  monthlyQuotaLabel,
} from "./lib/quota-display";
import { useQuotaClock } from "./lib/use-quota-clock";
import { useReportFilters } from "./lib/report-preferences";
import {
  preferenceSchemas as prefs,
  readPreference,
  usePreference,
  useScopedPreference,
  type LedgerColumnOverrides,
  type LedgerPageSize,
} from "./lib/preferences";
import { emptyLedgerColumnOverrides } from "./lib/ledger-columns";
import { accountFilterOptions } from "./lib/account-filter";
import { isEmptyAccount } from "./lib/account-order";
import {
  buildAccountListState,
  canSortGroupedAccounts,
  groupAccountsByPlatform,
  moveActiveGroup,
  reorderActiveAccount,
  type AccountGroup,
} from "./lib/account-groups";
import {
  AccountDragHandle,
  SortableAccountItem,
  SortableAccountList,
} from "./components/AccountSortable";
import { useAccountArchive } from "./lib/use-account-archive";
import { withAccountAliases } from "./lib/account-aliases";
import { AccountAvatarMark } from "./components/AccountAvatar";
import { planBadge } from "./lib/plan";
import { Segmented } from "./components/Segmented";
import {
  amount,
  cacheHitRate,
  compact,
  formatLatencyMs,
  formatPercent,
  formatTps,
  localTime,
  modelColor,
  modelLabel,
  numericAmount,
  quotaUnavailableNote,
  recordTps,
  summarize,
} from "./lib/report";
import { LedgerTable } from "./components/LedgerTable";
import { DateRangePicker, datePresets } from "./components/DateRangePicker";
import { UsageSummary } from "./components/UsageSummary";
import {
  bucketNames,
  spanDays,
  summaryFromLifetime,
  summaryFromView,
  trendInsights,
  unitNames,
} from "./lib/usage-summary";
import { isManualPlanPlatform } from "../shared/account-plan";
import { allTimeRange } from "../shared/date-range";
import { ReportTable } from "./components/ReportTable";
import { ModelDistribution } from "./components/ModelDistribution";
import { MobileFilters } from "./components/MobileFilters";
import { AccountCreditsRow, QuotaWindow } from "./components/QuotaWindow";
import { MobileHome } from "./components/MobileHome";
import { AboutPage } from "./components/AboutPage";
import {
  AccountRenameDialog,
  type RenameTarget,
} from "./components/AccountRenameDialog";
import {
  AccountPlanDialog,
  type PlanTarget,
} from "./components/AccountPlanDialog";
import {
  ReportBuildingPanel,
  ReportRebuildingNotice,
} from "./components/ReportBuilding";
import { LazyAccountTrend as AccountTrend } from "./components/LazyAccountTrend";
import { ChartStyleControl } from "./components/ChartStyleControl";
import { useMobileLayout } from "./lib/use-mobile-layout";
import { useLiveUpdates } from "./lib/use-live-updates";
import {
  createLedgerReadSignal,
  INITIAL_LEDGER_READ_TIMEOUT_MS,
  isLedgerNetworkError,
  isReportBuilding,
  ReportBuildingError,
  reportRefetchInterval,
  reportRetry,
  reportRetryDelay,
} from "./lib/report-building";
import type { ChartStyle } from "./components/UsageChart";
import type { ReportDimension } from "./lib/report";
import { Button } from "./components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "./components/ui/sheet";
import {
  SessionExpiredError,
  isLoginRedirect,
  isSessionExpired,
  reloadForSessionLogin,
} from "./lib/session";

const UsageChart = lazy(() =>
  import("./components/UsageChart").then((m) => ({ default: m.UsageChart })),
);
const primaryPages = [
  { id: "overview", name: "用量总览", icon: Activity },
  { id: "reports", name: "统计报表", icon: BarChart3 },
  { id: "ledger", name: "请求明细", icon: FileText },
] as const;
const pages = [
  ...primaryPages,
  { id: "settings", name: "关于", icon: Info },
] as const;
type Page = (typeof pages)[number]["id"];
const initialFilter: ReportFilter = {
  days: 7,
  model: "all",
  account: "all",
  search: "",
};

async function readLedger(
  viewQuery: ViewQuery,
  signal?: AbortSignal,
  refresh = true,
  timeoutMs?: number,
): Promise<LedgerView> {
  const { filter } = viewQuery;
  if (import.meta.env.VITE_METERLEAF_DEMO === "true") {
    const snapshot = createDemoLedger();
    return {
      ...createLedgerView(snapshot, viewQuery),
      lifetimeTotals: demoLifetimeTotals(snapshot),
    };
  }
  const params = new URLSearchParams(
    filter.dateRange ?? { days: String(filter.days) },
  );
  if (!refresh) params.set("refresh", "false");
  for (const key of ["model", "account", "search"] as const)
    params.set(key, filter[key]);
  for (const key of [
    "unit",
    "granularity",
    "dimension",
    "page",
    "pageSize",
    "sort",
    "desc",
  ] as const)
    params.set(key, String(viewQuery[key]));
  const readSignal = createLedgerReadSignal(signal, timeoutMs);
  try {
    const response = await fetch(`/api/view?${params.toString()}`, {
      signal: readSignal.signal,
      redirect: "manual",
    });
    if (isLoginRedirect(response)) throw new SessionExpiredError();
    if (response.status === 202)
      throw new ReportBuildingError((await response.json()) as ReportBuilding);
    if (!response.ok) {
      const reason =
        response.status === 408 || response.status === 504
          ? "网关超时"
          : response.status === 502 || response.status === 503
            ? "网关不可用"
            : `HTTP ${response.status}`;
      throw new Error(`报表读取失败：${reason}（HTTP ${response.status}）`);
    }
    try {
      return await response.json();
    } catch (error) {
      if (error instanceof SyntaxError)
        throw new Error("报表读取失败：响应格式无效", { cause: error });
      throw error;
    }
  } catch (error) {
    if (
      !readSignal.timedOut() &&
      error instanceof Error &&
      error.name === "AbortError"
    )
      throw error;
    if (isReportBuilding(error) || isSessionExpired(error)) throw error;
    if (error instanceof Error && error.message.startsWith("报表读取失败："))
      throw error;
    throw new Error("报表读取失败：网络连接异常", { cause: error });
  } finally {
    readSignal.cleanup();
  }
}

/** 账户微图固定为近七天小时用量，不跟随其他页面的模型或日期筛选。 */
function readAccountTrend(
  accountId: string,
  signal: AbortSignal,
  refresh: boolean,
) {
  return readLedger(
    {
      filter: { days: 7, model: "all", account: accountId, search: "" },
      unit: "tokens",
      granularity: "hour",
      dimension: "day",
      page: 0,
      pageSize: 1,
      sort: "occurredAt",
      desc: true,
    },
    signal,
    refresh,
  );
}

function formatUsd(value: string | null) {
  const numeric = numericAmount(value);
  return numeric === null ? "N/A" : amount(numeric, "usd");
}

function windowAmount(window: AccountWindow | null, unit: "usd", asOf: string) {
  if (!window || quotaState(window, asOf) === "expired") return "N/A";
  if (window.periodUsd == null) return "N/A";
  void unit;
  return formatUsd(window.periodUsd ?? null);
}

function readPage(): Page {
  const id = location.hash.slice(1);
  if (pages.some((p) => p.id === id)) return id as Page;
  return readPreference("page", prefs.page, "overview");
}

function DetailForecastValue({
  window,
  asOf,
  shortWindow = false,
}: {
  window: AccountWindow | null | undefined;
  asOf: string;
  shortWindow?: boolean;
}) {
  const detail = quotaForecastDetailParts(window, asOf, shortWindow);
  if (!detail) return null;
  return (
    <span className="detail-forecast">
      <span className="detail-forecast-headline" data-tone={detail.tone}>
        {detail.headline}
      </span>
      <span className="detail-forecast-basis">
        {detail.rates.map((rate, index) => (
          <span key={rate} className="detail-forecast-rate">
            {index > 0 ? `· ${rate}` : rate}
          </span>
        ))}
      </span>
    </span>
  );
}

function QuotaBar({
  window,
  label,
  asOf,
  reset,
  waiting = false,
  unopened = false,
  platform,
}: {
  window: AccountWindow | null;
  label: string;
  asOf: string;
  reset?: React.ReactNode;
  waiting?: boolean;
  unopened?: boolean;
  platform?: string | null;
}) {
  const percent = waiting ? null : quotaPercent(window, asOf);
  const suffix = waiting
    ? "等待更新"
    : unopened
      ? "已用 0% · 未开始计时"
      : quotaLabel(window, asOf, platform);
  return (
    <div className="quota-bar">
      <div>
        <span>{label}</span>
        <span className="tabular">{suffix}</span>
        {reset}
      </div>
      <div
        className="progress-track"
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent ?? undefined}
      >
        <span style={quotaFillStyle(percent)} />
      </div>
    </div>
  );
}

function AccountRow({
  account,
  asOf,
  onOpen,
  archived = false,
  compactUsage = false,
  usage,
}: {
  account: LedgerAccount;
  asOf: string;
  onOpen: () => void;
  archived?: boolean;
  compactUsage?: boolean;
  usage?: AccountLifetime;
}) {
  const accountUsage = account.lifetime ?? usage;
  const hasCredits = !archived && hasAccountCredits(account);
  const hasQuota =
    !archived &&
    Boolean(
      account.fiveHour ||
      account.sevenDay ||
      account.sevenDayFable ||
      account.monthly ||
      hasThirdPartyPool(account) ||
      hasCredits,
    );
  const windows = accountQuotaWindows(account, asOf, compactUsage);
  const quotaItems = windows.length + (hasCredits ? 1 : 0);
  const exhausted = accountQuotaExhausted(account, asOf);
  const status = archived ? "已归档" : exhausted ? null : "使用中";
  const plan = account.kind === "api" ? null : planBadge(account);
  const accountKind =
    account.kind === "api"
      ? "API 接入"
      : account.kind === "subscription"
        ? "订阅账户"
        : "账户类型未知";
  return (
    <button
      className="account-row"
      data-has-quota={hasQuota}
      data-quota-count={quotaItems}
      data-quota-exhausted={exhausted}
      data-has-estimate={
        !compactUsage || showQuotaEstimate(account.sevenDay, asOf)
      }
      onClick={onOpen}
    >
      <span className="account-identity">
        <span
          className="account-avatar"
          data-kind={account.kind}
          aria-hidden="true"
        >
          <AccountAvatarMark
            platform={account.platform}
            accountId={account.id}
            name={account.name}
          />
        </span>
        <span className="account-name">
          {/*
            套餐徽标放在第二行，名称独占首行，Team Premium 这类长徽标不挤压名称。
            有徽标的订阅账户不再写“订阅账户”；API、未知类型和缺少套餐的订阅仍显示类型。
          */}
          <span className="account-name-line">
            <strong title={account.name}>{account.name}</strong>
            {account.shared && (
              <span
                className="account-shared-icon"
                title="共享账户 · 含未采集的外部消费，不推算整周期美元金额"
                aria-label="共享账户"
              >
                <Users size={14} strokeWidth={1.85} aria-hidden="true" />
              </span>
            )}
          </span>
          <small>
            {plan && (
              <span className="plan-chip" data-tier={plan.tier ?? undefined}>
                {plan.label}
              </span>
            )}
            {!(plan && account.kind === "subscription") && (
              <span>{accountKind}</span>
            )}
          </small>
          {archived && (
            <span className="desktop-account-status" data-archived={archived}>
              <span aria-hidden="true" />
              {status}
            </span>
          )}
        </span>
      </span>
      {hasQuota ? (
        <>
          <span className="account-windows quota-window-list">
            {windows.map((selection) => (
              <QuotaWindow
                key={selection.key}
                selection={selection}
                asOf={asOf}
                estimate={compactUsage}
              />
            ))}
            {hasCredits && account.credits && (
              <AccountCreditsRow credits={account.credits} />
            )}
            {!quotaItems && (
              <span className="account-window-unavailable">
                {account.sampledAt
                  ? `${quotaUnavailableNote(account)}，收到新数据后自动恢复。`
                  : quotaUnavailableNote(account)}
              </span>
            )}
          </span>
          {!compactUsage &&
            windows.length > 0 &&
            (() => {
              const estText = estimateAmount(account.sevenDay, "usd", asOf);
              const sevenPct = quotaPercent(account.sevenDay, asOf);
              const showRemainingPct = estText === "N/A" && sevenPct !== null;
              const remainingPct = showRemainingPct
                ? Math.max(0, Math.round(100 - sevenPct))
                : null;
              const poolPrefix = hasThirdPartyPool(account) ? "Gemini " : "";
              return (
                <span className="account-capacity">
                  {/* 两个额度池的账户这里只放 Gemini 池的预估，Claude 池的预估在详情里。 */}
                  <small>
                    {showRemainingPct
                      ? `${poolPrefix}7d 剩余`
                      : `${poolPrefix}7d 预估`}
                  </small>
                  <AccountTrend
                    accountId={account.id}
                    load={readAccountTrend}
                    variant="line"
                    hideCaption
                  />
                  <strong
                    title={estimateDescription(
                      account.sevenDay,
                      "usd",
                      Boolean(account.shared),
                    )}
                  >
                    {/* TEMP(quota-drift): 漂移估算百分比加 `~` 标记。 */}
                    {showRemainingPct
                      ? `${account.sevenDay?.estimated ? "~" : ""}${remainingPct}%`
                      : estText === "N/A"
                        ? "—"
                        : estText}
                  </strong>
                </span>
              );
            })()}
        </>
      ) : (
        <span className="account-no-quota">
          {accountUsage ? (
            <span className="account-lifetime">
              <span>
                <Activity className="account-metric-icon" aria-hidden="true" />
                <small>
                  {account.lifetime ? "累计 Tokens" : "时段 Tokens"}
                </small>
                <strong>{compact(accountUsage.tokens)}</strong>
                {!compactUsage && (
                  <AccountTrend
                    accountId={account.id}
                    load={readAccountTrend}
                  />
                )}
              </span>
              <span>
                <Zap className="account-metric-icon" aria-hidden="true" />
                <small>{account.lifetime ? "累计请求" : "时段请求"}</small>
                <strong>{accountUsage.count.toLocaleString()}</strong>
                {!compactUsage && (
                  <AccountTrend
                    accountId={account.id}
                    load={readAccountTrend}
                    metric="requests"
                    variant="line"
                  />
                )}
              </span>
              <span>
                <Coins className="account-metric-icon" aria-hidden="true" />
                <small>费用</small>
                <strong>{formatUsd(accountUsage.usd)}</strong>
                {!compactUsage && (
                  <AccountTrend
                    accountId={account.id}
                    load={readAccountTrend}
                    metric="usd"
                  />
                )}
              </span>
            </span>
          ) : (
            <span>暂无用量数据</span>
          )}
          {compactUsage && (
            <AccountTrend accountId={account.id} load={readAccountTrend} />
          )}
        </span>
      )}
      <ArrowRight className="row-arrow" size={16} />
    </button>
  );
}

/**
 * 总览的账户区同时承担账户管理：使用中与已归档两份列表切换，每行带排序和管理菜单。
 * 额度按各自当前周期显示，不跟随总览的日期范围。
 */
function OverviewQuotas({
  accounts,
  groups,
  archivedCount,
  showArchived,
  onShowArchived,
  grouped,
  onGrouped,
  canGroup,
  canSort,
  editingOrder,
  onEditingOrder,
  onReorderAccount,
  onMoveGroup,
  asOf,
  onOpen,
  onRequests,
  renderActions,
  accountUsage,
  compactUsage = false,
}: {
  accounts: LedgerAccount[];
  groups: AccountGroup<LedgerAccount>[];
  archivedCount: number;
  showArchived: boolean;
  onShowArchived: (show: boolean) => void;
  grouped: boolean;
  onGrouped: (grouped: boolean) => void;
  canGroup: boolean;
  canSort: boolean;
  editingOrder: boolean;
  onEditingOrder: (editing: boolean) => void;
  onReorderAccount: (
    activeId: string,
    overId: string,
    groupAccountIds?: ReadonlySet<string>,
  ) => void;
  onMoveGroup: (groupKey: string, direction: "up" | "down") => void;
  asOf: string;
  onOpen: (account: LedgerAccount) => void;
  onRequests: (account: LedgerAccount) => void;
  renderActions: (account: LedgerAccount) => ReactNode;
  accountUsage?: Record<string, AccountLifetime>;
  compactUsage?: boolean;
}) {
  const sorting = editingOrder && !showArchived;
  const groupingActive = !showArchived && grouped && canGroup;
  const movableGroups = groups.filter((group) => !group.isOther);
  const canMoveGroups = sorting && groupingActive && movableGroups.length > 1;
  const renderAccountItem = (account: LedgerAccount, itemSorting: boolean) => (
    <SortableAccountItem
      className="account-list-item"
      key={account.id}
      id={account.id}
      enabled={itemSorting}
    >
      <AccountRow
        account={account}
        asOf={asOf}
        archived={showArchived}
        compactUsage={compactUsage}
        usage={accountUsage?.[account.id]}
        onOpen={() =>
          !showArchived && hasDetailQuota(account)
            ? onOpen(account)
            : onRequests(account)
        }
      />
      {renderActions(account)}
    </SortableAccountItem>
  );

  return (
    <section
      className="overview-quotas"
      aria-labelledby="overview-quotas-title"
    >
      <div className="section-heading">
        <h2 id="overview-quotas-title">
          {showArchived ? "已归档账户" : "账户额度"}
        </h2>
        <AccountHeadingActions
          archivedCount={archivedCount}
          showArchived={showArchived}
          onShowArchived={onShowArchived}
          editingOrder={editingOrder}
          onEditingOrder={onEditingOrder}
          canSort={canSort}
          grouped={grouped}
          onGrouped={onGrouped}
          canGroup={canGroup}
          compactGroupLabel={compactUsage}
          render={(props) => <Button variant="ghost" {...props} />}
        />
      </div>
      {groupingActive ? (
        <div className="account-groups" aria-label="按平台分组的账户额度">
          {groups.map((group, index) => {
            const headingId = `account-group-heading-${index}`;
            const groupSorting = sorting && group.accounts.length > 1;
            const groupIdSet = new Set(
              group.accounts.map((account) => account.id),
            );
            const movableIndex = group.isOther
              ? -1
              : movableGroups.findIndex((item) => item.key === group.key);
            return (
              <section
                className="account-group"
                key={group.key}
                aria-labelledby={headingId}
              >
                <div className="account-group-heading">
                  <h3 id={headingId} className="account-group-title">
                    <span className="account-group-name" title={group.label}>
                      {group.label}
                    </span>
                    <span className="account-group-count">
                      {group.accounts.length}
                    </span>
                  </h3>
                  {canMoveGroups && !group.isOther && (
                    <div className="account-group-order-actions">
                      <Button
                        variant="ghost"
                        size="icon"
                        className="account-group-move"
                        disabled={movableIndex <= 0}
                        aria-label={`上移 ${group.label} 分组`}
                        title={`上移 ${group.label} 分组`}
                        onClick={() => onMoveGroup(group.key, "up")}
                      >
                        <ChevronUp size={16} aria-hidden="true" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="account-group-move"
                        disabled={
                          movableIndex < 0 ||
                          movableIndex >= movableGroups.length - 1
                        }
                        aria-label={`下移 ${group.label} 分组`}
                        title={`下移 ${group.label} 分组`}
                        onClick={() => onMoveGroup(group.key, "down")}
                      >
                        <ChevronDown size={16} aria-hidden="true" />
                      </Button>
                    </div>
                  )}
                </div>
                <div
                  className="account-list"
                  aria-label={`${group.label} 账户`}
                >
                  <SortableAccountList
                    accounts={group.accounts}
                    enabled={groupSorting}
                    onReorder={(activeId, overId) =>
                      onReorderAccount(activeId, overId, groupIdSet)
                    }
                  >
                    {group.accounts.map((account) =>
                      renderAccountItem(account, groupSorting),
                    )}
                  </SortableAccountList>
                </div>
              </section>
            );
          })}
        </div>
      ) : (
        <div
          className="account-list"
          aria-label={showArchived ? "已归档账户列表" : "账户额度摘要"}
        >
          <SortableAccountList
            accounts={accounts}
            enabled={sorting}
            onReorder={onReorderAccount}
          >
            {accounts.map((account) => renderAccountItem(account, sorting))}
          </SortableAccountList>
          {!accounts.length && (
            <p className="empty-chart">
              {showArchived ? "暂无归档账户" : "暂无账户"}
            </p>
          )}
        </div>
      )}
    </section>
  );
}

export function App() {
  const queryClient = useQueryClient();
  const { paused: liveUpdatesPaused } = useLiveUpdates();
  const [localAccountOrder, setLocalAccountOrder] = usePreference<string[]>(
    "account-order",
    prefs.accountOrder,
    [],
  );
  const [localAccountGrouping, setLocalAccountGrouping] =
    usePreference<boolean>("account-grouping", prefs.accountGrouping, false);
  const [editingAccountOrder, setEditingAccountOrder] = useState(false);
  const [pendingOrder, setPendingOrder] = useState<string[] | null>(null);
  const [pendingGrouping, setPendingGrouping] = useState<boolean | null>(null);
  const orderSeqRef = useRef(0);
  const groupingSeqRef = useRef(0);
  const accountArchive = useAccountArchive();
  const serverDisplayWritable = Boolean(accountArchive.data?.writable);
  const serverOrder = accountArchive.data?.order;
  const serverGrouping = accountArchive.data?.grouping;
  // 服务端可写且已保存偏好时以服务端为准（跨端统一）；首次升级服务端尚未设置时保留并自动迁移本机已有偏好。
  const accountOrder =
    pendingOrder ??
    (serverDisplayWritable && serverOrder && serverOrder.length > 0
      ? serverOrder
      : localAccountOrder);
  const accountGrouping =
    pendingGrouping ??
    (serverDisplayWritable &&
    serverGrouping !== undefined &&
    serverGrouping !== null
      ? serverGrouping
      : localAccountGrouping);
  const migratedLocalOrderRef = useRef(false);
  const migratedLocalGroupingRef = useRef(false);
  useEffect(() => {
    if (
      !migratedLocalOrderRef.current &&
      serverDisplayWritable &&
      serverOrder !== undefined &&
      serverOrder.length === 0 &&
      localAccountOrder.length > 0
    ) {
      migratedLocalOrderRef.current = true;
      accountArchive.mutation.mutate({ order: localAccountOrder });
    }
  }, [
    serverDisplayWritable,
    serverOrder,
    localAccountOrder,
    accountArchive.mutation,
  ]);
  useEffect(() => {
    if (
      !migratedLocalGroupingRef.current &&
      serverDisplayWritable &&
      serverGrouping === null &&
      localAccountGrouping === true
    ) {
      migratedLocalGroupingRef.current = true;
      accountArchive.mutation.mutate({ grouping: true });
    }
  }, [
    serverDisplayWritable,
    serverGrouping,
    localAccountGrouping,
    accountArchive.mutation,
  ]);
  const setAccountOrder = (next: string[]) => {
    if (!serverDisplayWritable) {
      setLocalAccountOrder(next);
      return;
    }
    const seq = ++orderSeqRef.current;
    setPendingOrder(next);
    accountArchive.mutation.mutate(
      { order: next },
      {
        onSuccess: (state) => {
          if (orderSeqRef.current === seq) {
            setLocalAccountOrder(state.order ?? next);
          }
        },
        onSettled: () => {
          if (orderSeqRef.current === seq) setPendingOrder(null);
        },
      },
    );
  };
  const setAccountGrouping = (next: boolean) => {
    if (!serverDisplayWritable) {
      setLocalAccountGrouping(next);
      return;
    }
    const seq = ++groupingSeqRef.current;
    setPendingGrouping(next);
    accountArchive.mutation.mutate(
      { grouping: next },
      {
        onSuccess: (state) => {
          if (groupingSeqRef.current === seq) {
            setLocalAccountGrouping(state.grouping ?? next);
          }
        },
        onSettled: () => {
          if (groupingSeqRef.current === seq) setPendingGrouping(null);
        },
      },
    );
  };
  const accountMerge = useAccountMerge();
  const [accountToMerge, setAccountToMerge] = useState<LedgerAccount | null>(
    null,
  );
  const [accountToHide, setAccountToHide] = useState<LedgerAccount | null>(
    null,
  );
  const [accountToRename, setAccountToRename] = useState<RenameTarget | null>(
    null,
  );
  const [accountToPlan, setAccountToPlan] = useState<PlanTarget | null>(null);
  // 归档列表只是总览账户区的临时切换，重新打开应用时回到使用中的账户。
  const [showArchived, setShowArchived] = useState(false);
  const [reportDimension, setReportDimension] = usePreference<ReportDimension>(
    "report-dimension",
    prefs.dimension,
    "day",
  );
  const [page, setPage] = useState<Page>(readPage);
  const smallScreen = useMobileLayout();
  const [mobileLayout, setMobileLayout] = usePreference(
    "mobile-layout",
    prefs.mobileLayout,
    "app",
  );
  const mobile = smallScreen && mobileLayout === "app";
  useEffect(() => {
    document.documentElement.dataset.mobileLayout = mobileLayout;
  }, [mobileLayout]);
  const scrollPositions = useRef<Partial<Record<Page, number>>>({});
  useEffect(() => {
    if (!mobile) return;
    window.scrollTo(0, scrollPositions.current[page] ?? 0);
    const rememberScroll = () => {
      scrollPositions.current[page] = window.scrollY;
    };
    window.addEventListener("scroll", rememberScroll, { passive: true });
    return () => window.removeEventListener("scroll", rememberScroll);
  }, [page, mobile]);
  const [, rememberPage] = usePreference<Page>("page", prefs.page, "overview");
  useEffect(() => {
    rememberPage(page);
  }, [page, rememberPage]);
  const [filter, setFilter] = useReportFilters(
    page === "overview" ? "home" : page,
  );
  const [settledSearch, setSettledSearch] = useState({
    page,
    value: filter.search,
  });
  // 输入即时显示，只有文本搜索合并短时间内的按键；清空与日期修改不等待防抖。
  useEffect(() => {
    if (!filter.search) {
      setSettledSearch({ page, value: "" });
      return;
    }
    const timer = setTimeout(
      () => setSettledSearch({ page, value: filter.search }),
      150,
    );
    return () => clearTimeout(timer);
  }, [filter.search, page]);
  const searchForQuery =
    filter.search && settledSearch.page === page ? settledSearch.value : "";
  const searchPending = filter.search !== searchForQuery;
  // 合并后的总览使用新的偏好范围，不沿用旧「时间段用量」的小时粒度等选择。
  const viewScope = page === "overview" ? "home" : page;
  const [unit, setUnit] = useScopedPreference<ReportUnit>(
    viewScope,
    "unit",
    prefs.unit,
    page === "overview" ? "tokens" : "usd",
  );
  const [granularity, setGranularity] = useScopedPreference<Granularity>(
    viewScope,
    "granularity",
    prefs.granularity,
    "day",
  );
  const [chartStyle, setChartStyle] = useScopedPreference<ChartStyle>(
    viewScope,
    "chart",
    prefs.chart,
    "area",
  );
  const [selected, setSelected] = useState<LedgerRecord | null>(null);
  const selectedRequestId = useRef<string | null>(null);
  const selectRecord = useCallback((record: LedgerRecord) => {
    selectedRequestId.current = record.id;
    setSelected(record);
  }, []);
  // 后台刷新可能移除原触发元素；按请求身份恢复，离开当前页时回到表格而非 body。
  const requestReturnFocus = useCallback(() => {
    return (
      [
        ...document.querySelectorAll<HTMLButtonElement>("[data-request-id]"),
      ].find(
        (button) =>
          button.dataset.requestId === selectedRequestId.current &&
          button.getClientRects().length > 0,
      ) ??
      [
        ...document.querySelectorAll<HTMLElement>(
          ".request-table-scroll, .mobile-request-list",
        ),
      ].find((element) => element.getClientRects().length > 0) ??
      document.querySelector<HTMLElement>("#main-content")
    );
  }, []);
  const [selectedAccount, setSelectedAccount] = useState<LedgerAccount | null>(
    null,
  );
  const [mobileOpen, setMobileOpen] = useState(false);
  useEffect(() => {
    if (mobile) setMobileOpen(false);
  }, [mobile]);
  const [recordPage, setRecordPage] = useState(0);
  const [recordPageSize, setRecordPageSize] = usePreference<LedgerPageSize>(
    "ledger-page-size",
    prefs.ledgerPageSize,
    12,
  );
  const [ledgerColumnOverrides, setLedgerColumnOverrides] =
    usePreference<LedgerColumnOverrides>(
      "ledger-column-overrides",
      prefs.ledgerColumnOverrides,
      emptyLedgerColumnOverrides,
    );
  const [recordSort, setRecordSort] = useScopedPreference<{
    id: string;
    desc: boolean;
  }>(page, "record-sort", prefs.recordSort, {
    id: "occurredAt",
    desc: true,
  });
  const [ledgerStart, setLedgerStart] = usePreference(
    "ledger-start",
    prefs.ledgerStart,
    null,
  );
  // 历史至今在查询前换成自然日范围；首条记录时间未知时先读近 30 天拿到累计起点。
  const { all: allTime, ...selectedFilter } = filter;
  const allRange =
    allTime && ledgerStart
      ? allTimeRange(ledgerStart, new Date().toISOString())
      : undefined;
  const rangePending = Boolean(allTime && !ledgerStart);
  const queryFilter: ReportFilter = {
    ...selectedFilter,
    ...(allTime ? { days: 30, dateRange: allRange } : {}),
    // 总览只按时间切换；模型和账户拆分交给统计报表。
    ...(page === "overview" ? { model: "all", account: "all" } : {}),
    search: page === "overview" ? "" : searchForQuery,
  };
  const viewQuery: ViewQuery = {
    filter: queryFilter,
    unit: "usd",
    granularity,
    // 总览只需要分组合计来求 Tokens 构成，按模型分组的行数最少。
    dimension: page === "overview" ? "model" : reportDimension,
    page: page === "overview" ? 0 : recordPage,
    pageSize: page === "overview" ? 1 : recordPageSize,
    sort: recordSort.id,
    desc: recordSort.desc,
  };
  const query = useQuery({
    queryKey: ["ledger", viewQuery],
    // 新范围尚在读取时保留成功报表；更新状态区分旧结果，避免表格和图表反复卸载。
    placeholderData: keepPreviousData,
    // 刷新期间只取结果，不能让结果轮询再次触发后台重算。
    queryFn: ({ signal, client, queryKey }) => {
      const cached = client.getQueryData<LedgerView>(queryKey);
      const failed = client.getQueryState(queryKey)?.status === "error";
      return readLedger(
        viewQuery,
        signal,
        failed || !cached?.reportStatus?.refreshing,
        cached ? undefined : INITIAL_LEDGER_READ_TIMEOUT_MS,
      );
    },
    // 仅在报表后台计算期间读取结果；同步完成由公共同步控件使所有报表缓存失效。
    refetchInterval: (query) => reportRefetchInterval(query, liveUpdatesPaused),
    retry: reportRetry,
    retryDelay: reportRetryDelay,
    refetchOnWindowFocus: false,
  });
  const disconnectedOnLoad = useRef(false);
  const refetchDisconnectedLedger = query.refetch;
  const retryDisconnectedQueries = useCallback(() => {
    void refetchDisconnectedLedger();
    void queryClient.refetchQueries({
      predicate: (item) =>
        item.state.status === "error" && item.queryKey[0] !== "ledger",
    });
  }, [queryClient, refetchDisconnectedLedger]);
  const waitingForNetwork =
    !query.data && isLedgerNetworkError(query.error) && !liveUpdatesPaused;
  useEffect(() => {
    if (!query.data && isLedgerNetworkError(query.error)) {
      disconnectedOnLoad.current = true;
    } else if (query.data && disconnectedOnLoad.current) {
      disconnectedOnLoad.current = false;
      void queryClient.refetchQueries({
        predicate: (item) =>
          item.state.status === "error" && item.queryKey[0] !== "ledger",
      });
    }
  }, [query.data, query.error, queryClient]);
  useEffect(() => {
    if (!waitingForNetwork) return;
    const retryNow = () => {
      if (document.visibilityState === "visible") retryDisconnectedQueries();
    };
    window.addEventListener("online", retryNow);
    document.addEventListener("visibilitychange", retryNow);
    return () => {
      window.removeEventListener("online", retryNow);
      document.removeEventListener("visibilitychange", retryNow);
    };
  }, [waitingForNetwork, retryDisconnectedQueries]);
  useEffect(() => {
    const onHash = () => setPage(readPage());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  useEffect(() => {
    document.title = `${pages.find((item) => item.id === page)?.name} · Meterleaf`;
  }, [page]);
  const selectedView = query.data;
  const accountAliases = accountArchive.data?.aliases;
  const snapshot = useMemo(
    () => selectedView && withAccountAliases(selectedView, accountAliases),
    [selectedView, accountAliases],
  );
  // 切换报表查询时保留额度摘要，不能让独立订阅窗口随报表加载状态消失。
  const [lastSnapshot, setLastSnapshot] = useState<LedgerView>();
  useEffect(() => {
    if (selectedView) setLastSnapshot(selectedView);
  }, [selectedView]);
  const quotaSnapshot =
    snapshot ??
    (lastSnapshot
      ? withAccountAliases(lastSnapshot, accountAliases)
      : undefined);
  /** 重命名对话框需要上游原名作为默认值，别名清空后恢复它。 */
  const upstreamAccountName = (id: string) =>
    (selectedView ?? lastSnapshot)?.accounts.find((item) => item.id === id)
      ?.name;
  const quotaAsOf = useQuotaClock(quotaSnapshot);
  const detailWindows = selectedAccount
    ? accountQuotaWindows(selectedAccount, quotaAsOf, smallScreen)
    : [];
  /** 两个额度池的账户在详情里给 Gemini 池的行加池名，和 Claude 池的行区分。 */
  const detailPool =
    selectedAccount && hasThirdPartyPool(selectedAccount) ? "Gemini " : "";
  const lifetimeStart = quotaSnapshot?.lifetimeTotals?.from ?? null;
  useEffect(() => {
    if (lifetimeStart && lifetimeStart !== ledgerStart)
      setLedgerStart(lifetimeStart);
  }, [lifetimeStart, ledgerStart, setLedgerStart]);
  const hiddenIds = new Set(accountArchive.data?.hidden ?? []);
  const archivedIds = new Set(accountArchive.data?.archived ?? []);
  const sharedIds = new Set(accountArchive.data?.shared ?? []);
  const accountList = buildAccountListState(
    quotaSnapshot?.accounts ?? [],
    accountOrder,
    { hidden: hiddenIds, archived: archivedIds, isEmpty: isEmptyAccount },
  );
  const activeAccounts = accountList.active;
  const archivedAccounts = accountList.archived;
  const activeIdSet = new Set(activeAccounts.map((account) => account.id));
  const accountGroups = groupAccountsByPlatform(activeAccounts);
  const canGroupAccounts = accountGroups.length > 1;
  const groupingActive = !showArchived && accountGrouping && canGroupAccounts;
  const canSortAccounts = groupingActive
    ? canSortGroupedAccounts(accountGroups)
    : activeAccounts.length > 1;
  const activeEditingOrder = editingAccountOrder && canSortAccounts;
  useEffect(() => {
    if (editingAccountOrder && !canSortAccounts) {
      setEditingAccountOrder(false);
    }
  }, [editingAccountOrder, canSortAccounts]);
  const accountFilterChoices = accountFilterOptions(
    activeAccounts,
    quotaSnapshot?.accounts ?? [],
    filter.account,
    { archived: archivedIds, hidden: hiddenIds },
  );
  const showArchivedAccounts = (show: boolean) => {
    setEditingAccountOrder(false);
    setShowArchived(show);
  };
  const reorderVisibleAccount = (
    activeId: string,
    overId: string,
    groupAccountIds?: ReadonlySet<string>,
  ) => {
    setAccountOrder(
      reorderActiveAccount(
        accountList.orderIds,
        activeIdSet,
        activeId,
        overId,
        groupAccountIds,
      ),
    );
  };
  const moveVisibleGroup = (groupKey: string, direction: "up" | "down") => {
    setAccountOrder(
      moveActiveGroup(
        accountList.orderIds,
        activeIdSet,
        accountGroups,
        groupKey,
        direction,
      ),
    );
  };
  /** 账户区每行的拖拽手柄与管理菜单，Web 总览和手机首页共用。 */
  const renderAccountActions = (account: LedgerAccount) => {
    return (
      <>
        {activeEditingOrder && !showArchived && (
          <AccountDragHandle name={account.name} />
        )}
        <ActionMenu.Root>
          <ActionMenu.Trigger
            className="account-menu-trigger"
            render={<Button variant="ghost" size="icon" />}
            aria-label={`${account.name} 账户操作`}
            title="账户操作"
          >
            <MoreHorizontal size={18} />
          </ActionMenu.Trigger>
          <ActionMenu.Portal>
            <ActionMenu.Positioner
              side="bottom"
              align="end"
              sideOffset={4}
              className="account-menu-positioner"
            >
              <ActionMenu.Popup className="account-menu-popup">
                <ActionMenu.Item
                  className="account-menu-item"
                  disabled={
                    !accountMerge.data?.writable ||
                    accountMerge.mutation.isPending
                  }
                  onClick={() => {
                    accountMerge.mutation.reset();
                    void accountMerge.refetch();
                    setAccountToMerge(account);
                  }}
                >
                  <Layers3 size={16} />
                  合并额度与用量
                </ActionMenu.Item>
                {!accountArchive.data?.writable && (
                  <p className="account-readonly-note">
                    {accountArchive.isError
                      ? "账户状态读取失败"
                      : accountArchive.isPending
                        ? "正在读取账户状态"
                        : "只读数据，无法修改账户"}
                  </p>
                )}
                <ActionMenu.Item
                  className="account-menu-item"
                  disabled={
                    !accountArchive.data?.writable ||
                    accountArchive.mutation.isPending
                  }
                  onClick={() => {
                    accountArchive.mutation.reset();
                    setAccountToRename({
                      id: account.id,
                      name: account.name,
                      upstreamName:
                        upstreamAccountName(account.id) ?? account.name,
                      hasAlias: Boolean(accountAliases?.[account.id]),
                    });
                  }}
                >
                  <PencilLine size={16} />
                  重命名
                </ActionMenu.Item>
                {isManualPlanPlatform(account.platform) &&
                  accountArchive.data?.plans && (
                    <ActionMenu.Item
                      className="account-menu-item"
                      disabled={
                        !accountArchive.data.writable ||
                        accountArchive.mutation.isPending
                      }
                      onClick={() => {
                        const platform = account.platform;
                        if (!isManualPlanPlatform(platform)) return;
                        accountArchive.mutation.reset();
                        setAccountToPlan({
                          id: account.id,
                          name: account.name,
                          plan:
                            accountArchive.data?.plans?.[account.id] ?? null,
                          platform,
                        });
                      }}
                    >
                      <BadgeCheck size={16} />
                      设置套餐
                    </ActionMenu.Item>
                  )}
                {accountArchive.data?.shared && (
                  <ActionMenu.Item
                    className="account-menu-item"
                    disabled={
                      !accountArchive.data.writable ||
                      accountArchive.mutation.isPending
                    }
                    onClick={() =>
                      accountArchive.mutation.mutate({
                        id: account.id,
                        shared: !(
                          sharedIds.has(account.id) || Boolean(account.shared)
                        ),
                      })
                    }
                  >
                    <Users size={16} />
                    {sharedIds.has(account.id) || account.shared
                      ? "取消共享标记"
                      : "标记为共享账户"}
                  </ActionMenu.Item>
                )}
                <ActionMenu.Item
                  className="account-menu-item"
                  disabled={
                    !accountArchive.data?.writable ||
                    accountArchive.mutation.isPending
                  }
                  onClick={() =>
                    accountArchive.mutation.mutate({
                      id: account.id,
                      archived: !archivedIds.has(account.id),
                    })
                  }
                >
                  {archivedIds.has(account.id) ? (
                    <ArchiveRestore size={16} />
                  ) : (
                    <Archive size={16} />
                  )}
                  {archivedIds.has(account.id) ? "恢复账户" : "归档账户"}
                </ActionMenu.Item>
                <ActionMenu.Item
                  className="account-menu-item"
                  disabled={
                    !accountArchive.data?.writable ||
                    accountArchive.mutation.isPending
                  }
                  onClick={() => setAccountToHide(account)}
                >
                  <Trash2 size={16} />
                  删除账户
                </ActionMenu.Item>
              </ActionMenu.Popup>
            </ActionMenu.Positioner>
          </ActionMenu.Portal>
        </ActionMenu.Root>
      </>
    );
  };
  useEffect(() => {
    if (!snapshot) return;
    setSelectedAccount((current) =>
      current
        ? (snapshot.accounts.find((account) => account.id === current.id) ??
          null)
        : null,
    );
  }, [snapshot]);
  useEffect(() => {
    if (!snapshot) return;
    // 分页结果不包含某条记录，不代表记录被删除；保留正在阅读的详情直到用户关闭。
    setSelected((current) =>
      current
        ? (snapshot.records.find((row) => row.id === current.id) ?? current)
        : null,
    );
  }, [snapshot]);
  const view = snapshot?.view;
  // 查询切换不撤销已知选项，否则受控选择器可能将仍有效的选择重置。
  const modelNames = quotaSnapshot?.view.models ?? [];
  const records = snapshot?.records ?? [];
  const changeRecordPage = useCallback(
    (next: number) => {
      const current = snapshot?.view;
      if (
        current &&
        current.page >= Math.max(1, Math.ceil(current.count / current.pageSize))
      ) {
        // 总量收缩后其它页的缓存也可能已过时，回页时必须重新读取。
        void queryClient.invalidateQueries({
          queryKey: ["ledger"],
          refetchType: "none",
        });
      }
      setRecordPage(next);
    },
    [queryClient, snapshot],
  );
  const emptySummary = {
    value: 0,
    hasKnown: false,
    knownRows: 0,
    incompleteRows: 0,
  };
  // 历史起点尚未读到时，当前结果只是近 30 天占位，不能当作历史至今展示。
  const unitView = rangePending ? undefined : view?.units[unit];
  const totalSummary = unitView?.totalSummary ?? emptySummary;
  const total = totalSummary.value;
  const usdNote = "标准 API 估值";
  const summaryAsOf = snapshot?.asOf ?? new Date().toISOString();
  // 首页历史至今读全历史累计，其它范围与统计报表都读当前报表结果。
  const usageSummary =
    page === "overview" && allTime && quotaSnapshot?.lifetimeTotals
      ? summaryFromLifetime(quotaSnapshot.lifetimeTotals, usdNote)
      : view && !rangePending
        ? summaryFromView(
            view,
            usdNote,
            allTime ? { since: ledgerStart, asOf: summaryAsOf } : null,
          )
        : null;
  // 首页历史至今读全历史累计，不依赖区间报表；其余摘要在新范围返回前沿用旧结果。
  const summaryUpdating =
    query.isPlaceholderData &&
    !(page === "overview" && allTime && quotaSnapshot?.lifetimeTotals);
  const insights = trendInsights(
    unitView?.points ?? [],
    totalSummary.hasKnown ? total : null,
    view?.count ?? 0,
  );
  const rangePreset = datePresets(summaryAsOf).find((item) =>
    allTime
      ? item.all
      : !item.all &&
        (filter.dateRange
          ? item.dateRange?.from === filter.dateRange.from &&
            item.dateRange.to === filter.dateRange.to
          : !item.dateRange && item.days === filter.days),
  );
  const rangePresetId = rangePreset?.id ?? null;
  const rangeTitle = (() => {
    if (rangePreset) return rangePreset.label;
    if (!filter.dateRange) return `近 ${filter.days} 天`;
    return filter.dateRange.from === filter.dateRange.to
      ? filter.dateRange.from
      : `${filter.dateRange.from} ~ ${filter.dateRange.to}`;
  })();
  const breakdown = unitView?.breakdown ?? [];
  const selectedTokenSummary = selected
    ? summarize([selected], "tokens")
    : null;
  const navigate = (next: Page) => {
    setRecordPage(0);
    location.hash = next;
    setPage(next);
    setMobileOpen(false);
  };
  const patchFilter = (patch: Partial<ReportFilter>) => {
    setRecordPage(0);
    setFilter((current) => ({ ...current, ...patch }));
    // 总览换范围时顺带换到合适的趋势粒度，之后仍可手动调整。
    if (page === "overview" && ("days" in patch || "all" in patch)) {
      const days = patch.all
        ? ledgerStart
          ? spanDays(ledgerStart, summaryAsOf)
          : 30
        : patch.dateRange
          ? spanDays(
              `${patch.dateRange.from}T00:00:00+08:00`,
              `${patch.dateRange.to}T00:00:00+08:00`,
            )
          : (patch.days ?? filter.days);
      setGranularity(days <= 2 ? "hour" : days <= 120 ? "day" : "week");
    }
  };
  const openAccountRequests = (accountId: string) => {
    // 总览钻取沿用当前时段；账户页钻取保留请求页自己的日期。
    setFilter(
      (current) => ({
        ...current,
        ...(page === "overview"
          ? {
              days: filter.days,
              dateRange: filter.dateRange,
              all: filter.all,
              model: "all",
            }
          : { model: "all" }),
        account: accountId,
        search: "",
      }),
      "ledger",
    );
    navigate("ledger");
  };
  const nav = (
    <>
      <a
        href="#overview"
        className="brand"
        onClick={() => navigate("overview")}
      >
        <img
          className="brand-icon"
          src="/favicon.svg"
          alt=""
          width="32"
          height="32"
        />
        <span>Meterleaf</span>
      </a>
      <nav aria-label="主导航">
        {primaryPages.map((item) => (
          <button
            key={item.id}
            onClick={() => navigate(item.id)}
            aria-current={page === item.id ? "page" : undefined}
            className={page === item.id ? "active" : ""}
          >
            <item.icon size={17} />
            <span>{item.name}</span>
          </button>
        ))}
      </nav>
      <div className="sidebar-bottom">
        <button
          className="about-link"
          aria-current={page === "settings" ? "page" : undefined}
          onClick={() => navigate("settings")}
        >
          <Info size={15} />
          关于 Meterleaf <span>{appVersion}</span>
        </button>
      </div>
    </>
  );
  return (
    <div className="app-shell" data-page={page}>
      <a
        className="skip-link"
        href="#main-content"
        onClick={(event) => {
          // 页内焦点跳转不能改写用于页面导航的 hash。
          event.preventDefault();
          document.getElementById("main-content")?.focus();
        }}
      >
        跳到主要内容
      </a>
      <aside className="sidebar">{nav}</aside>
      <div className="main-shell">
        <header
          className={`topbar ${mobile ? "app-topbar" : ""} ${mobile && page === "overview" ? "app-home-topbar" : ""}`}
        >
          <div className="topbar-title">
            <Button
              className="mobile-menu"
              variant="ghost"
              size="icon"
              aria-label="打开导航"
              onClick={() => setMobileOpen(true)}
            >
              <Menu size={18} />
            </Button>
            <Button
              className="mobile-about"
              variant="ghost"
              size="icon"
              aria-label="关于 Meterleaf"
              title="关于 Meterleaf"
              onClick={() => navigate("settings")}
            >
              <Info size={20} />
            </Button>
            {mobile && page === "overview" ? (
              <a
                className="mobile-brand"
                href="#overview"
                aria-label="Meterleaf 首页"
              >
                <img src="/favicon.svg" width="30" height="30" alt="" />
                <span>Meterleaf</span>
                <h1 id="page-title" className="sr-only">
                  用量总览
                </h1>
              </a>
            ) : mobile ? (
              <h1 id="page-title">{pages.find((p) => p.id === page)?.name}</h1>
            ) : (
              <>
                <a
                  className="mobile-brand"
                  href="#overview"
                  aria-label="Meterleaf 首页"
                >
                  <span>
                    Meterleaf
                    <small>{pages.find((p) => p.id === page)?.name}</small>
                  </span>
                </a>
                <h1 id="page-title">
                  {pages.find((p) => p.id === page)?.name}
                </h1>
              </>
            )}
          </div>
          <div className="topbar-actions">
            <span className="timezone-label">Asia/Shanghai</span>
            {import.meta.env.VITE_METERLEAF_DEMO !== "true" && (
              <div className="app-sync">
                <SyncControl compact={mobile} />
              </div>
            )}
            {snapshot?.mode === "demo" && (
              <span className="demo-badge">演示数据</span>
            )}
            {page !== "settings" && (
              <ThemeControl
                hidden={mobile}
                mobileLayout={mobileLayout}
                onMobileLayoutChange={setMobileLayout}
              />
            )}
          </div>
        </header>
        <main
          id="main-content"
          aria-labelledby="page-title"
          tabIndex={-1}
          aria-busy={
            searchPending ||
            query.isFetching ||
            (!query.isError && snapshot?.reportStatus?.refreshing) ||
            false
          }
        >
          {page === "settings" && (
            <AboutPage
              mode={snapshot?.mode}
              mobileLayout={mobileLayout}
              onMobileLayoutChange={setMobileLayout}
            />
          )}
          {page !== "settings" && (
            <MobileFilters
              enabled={mobile}
              page={page}
              presets={
                page === "overview" ? (
                  <div className="mobile-period-presets">
                    {datePresets(summaryAsOf)
                      .filter((preset) =>
                        ["all", "7", "30"].includes(preset.id),
                      )
                      .map((preset) => (
                        <button
                          key={preset.id}
                          aria-pressed={preset.id === rangePresetId}
                          onClick={() =>
                            patchFilter({
                              days: preset.days,
                              dateRange: preset.dateRange,
                              all: preset.all,
                            })
                          }
                        >
                          {preset.all
                            ? "全部"
                            : preset.id === "today"
                              ? "今天"
                              : `${preset.days} 天`}
                        </button>
                      ))}
                    <DateRangePicker
                      value={filter}
                      asOf={summaryAsOf}
                      allRange={allRange}
                      onChange={patchFilter}
                    />
                  </div>
                ) : undefined
              }
              primary={
                <>
                  {page !== "overview" && (
                    <FilterSelect
                      label="快捷模型筛选"
                      value={filter.model}
                      onChange={(model) => patchFilter({ model })}
                      icon={<Layers3 size={15} />}
                      options={[
                        { value: "all", label: "全部模型" },
                        ...modelNames.map((model) => ({
                          value: model,
                          label: modelLabel(model),
                        })),
                      ]}
                    />
                  )}
                </>
              }
              summary={(page === "overview"
                ? [rangeTitle, usdNote]
                : [
                    filter.model !== "all" ? modelLabel(filter.model) : null,
                    filter.account === "all"
                      ? "全部账户"
                      : (accountFilterChoices.find(
                          (option) => option.value === filter.account,
                        )?.label ?? filter.account),
                  ]
              )
                .filter(Boolean)
                .join(" · ")}
              date={
                <DateRangePicker
                  value={filter}
                  asOf={summaryAsOf}
                  allRange={allRange}
                  onChange={patchFilter}
                />
              }
            >
              {page !== "overview" && (
                <FilterSelect
                  label="模型筛选"
                  value={filter.model}
                  onChange={(model) => patchFilter({ model })}
                  icon={<Layers3 size={15} />}
                  options={[
                    { value: "all", label: "全部模型" },
                    ...modelNames.map((model) => ({
                      value: model,
                      label: modelLabel(model),
                    })),
                  ]}
                />
              )}
              {page !== "overview" && (
                <FilterSelect
                  label="账户筛选"
                  value={filter.account}
                  onChange={(account) => patchFilter({ account })}
                  icon={<Wallet size={15} />}
                  options={[
                    { value: "all", label: "全部账户" },
                    ...accountFilterChoices,
                  ]}
                />
              )}
              {mobile && page === "overview" && (
                <>
                  <Segmented
                    label="时间粒度"
                    value={granularity}
                    onChange={setGranularity}
                    options={[
                      { value: "hour", label: "时" },
                      { value: "day", label: "天" },
                      { value: "week", label: "周" },
                    ]}
                  />
                </>
              )}
              {page !== "overview" &&
                (filter.account !== "all" ||
                  filter.model !== "all" ||
                  filter.search ||
                  filter.dateRange ||
                  filter.all) && (
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label="清除筛选"
                    title="清除筛选"
                    onClick={() => setFilter(initialFilter)}
                  >
                    <X size={14} />
                  </Button>
                )}
            </MobileFilters>
          )}
          {page === "overview" &&
            ((Boolean(snapshot) && accountArchive.isError) ||
              accountArchive.mutation.isError) && (
              <p role="alert" className="sync-warning">
                {accountArchive.mutation.error?.message ??
                  "账户归档状态读取失败，请刷新重试"}
              </p>
            )}
          {snapshot &&
            !query.isError &&
            snapshot.reportStatus?.rebuilding &&
            !snapshot.reportStatus.lastError && <ReportRebuildingNotice />}
          {snapshot && isReportBuilding(query.error) && (
            <ReportRebuildingNotice />
          )}
          {snapshot &&
            !isReportBuilding(query.error) &&
            (query.isError || snapshot.reportStatus?.lastError) && (
              <div role="alert" className="report-error sync-warning">
                <span>
                  {query.isError
                    ? `刷新失败（${query.error instanceof Error ? query.error.message : "报表读取失败"}），当前显示上次成功的数据。`
                    : "刷新失败，当前显示上次成功的数据。"}
                </span>
                {isSessionExpired(query.error) ? (
                  <Button
                    variant="ghost"
                    onClick={() => void reloadForSessionLogin()}
                  >
                    <LogIn size={14} aria-hidden="true" />
                    重新登录
                  </Button>
                ) : (
                  <Button
                    variant="ghost"
                    disabled={
                      query.isFetching ||
                      (!query.isError && snapshot.reportStatus?.refreshing)
                    }
                    onClick={() => void query.refetch()}
                  >
                    <RefreshCw size={14} aria-hidden="true" />
                    重试
                  </Button>
                )}
              </div>
            )}
          {page === "overview" &&
            quotaSnapshot &&
            (mobile ? (
              <MobileHome
                snapshot={quotaSnapshot}
                accounts={showArchived ? archivedAccounts : activeAccounts}
                asOf={quotaAsOf}
                summary={usageSummary}
                rangeLabel={rangeTitle}
                summaryUpdating={summaryUpdating}
                onAccount={setSelectedAccount}
                onRequests={(account) => openAccountRequests(account.id)}
                showArchived={showArchived}
                grouped={accountGrouping}
                editingOrder={activeEditingOrder}
                onReorderAccount={reorderVisibleAccount}
                onMoveGroup={moveVisibleGroup}
                renderAccountActions={renderAccountActions}
                accountHeadingActions={
                  <AccountHeadingActions
                    archivedCount={archivedAccounts.length}
                    showArchived={showArchived}
                    onShowArchived={showArchivedAccounts}
                    editingOrder={activeEditingOrder}
                    onEditingOrder={setEditingAccountOrder}
                    canSort={canSortAccounts}
                    grouped={accountGrouping}
                    onGrouped={setAccountGrouping}
                    canGroup={canGroupAccounts}
                    compactGroupLabel
                    render={(props) => <button type="button" {...props} />}
                  />
                }
              />
            ) : (
              <>
                {usageSummary ? (
                  <UsageSummary
                    data={usageSummary}
                    label={`${rangeTitle}用量摘要`}
                    updating={summaryUpdating}
                  />
                ) : (
                  <div
                    className="lifetime-summary usage-summary loading-panel"
                    role="status"
                  >
                    正在读取用量摘要…
                  </div>
                )}
                <OverviewQuotas
                  accounts={showArchived ? archivedAccounts : activeAccounts}
                  groups={accountGroups}
                  archivedCount={archivedAccounts.length}
                  showArchived={showArchived}
                  onShowArchived={showArchivedAccounts}
                  grouped={accountGrouping}
                  onGrouped={setAccountGrouping}
                  canGroup={canGroupAccounts}
                  canSort={canSortAccounts}
                  editingOrder={activeEditingOrder}
                  onEditingOrder={setEditingAccountOrder}
                  onReorderAccount={reorderVisibleAccount}
                  onMoveGroup={moveVisibleGroup}
                  asOf={quotaAsOf}
                  accountUsage={snapshot?.view.accountUsage}
                  compactUsage={smallScreen}
                  onOpen={setSelectedAccount}
                  onRequests={(account) => openAccountRequests(account.id)}
                  renderActions={renderAccountActions}
                />
              </>
            ))}
          {query.isPending ? (
            <div className="loading-panel" role="status">
              正在读取账本…
            </div>
          ) : !snapshot && isReportBuilding(query.error) ? (
            <ReportBuildingPanel since={query.error.since} />
          ) : !snapshot && isSessionExpired(query.error) ? (
            <div className="empty-state" role="alert">
              <LogIn />
              <h2>登录已过期</h2>
              <p>刷新页面重新登录后即可继续查看账本。</p>
              <Button onClick={() => void reloadForSessionLogin()}>
                重新登录
              </Button>
            </div>
          ) : !snapshot ? (
            <div className="empty-state" role="alert">
              <Database />
              <h2>账本读取失败</h2>
              {isLedgerNetworkError(query.error) && (
                <p>网络连接异常，恢复联网后会自动读取账本。</p>
              )}
              <Button
                disabled={query.isFetching}
                onClick={retryDisconnectedQueries}
              >
                {query.isFetching ? "正在重连…" : "重新读取"}
              </Button>
            </div>
          ) : (
            <>
              {page === "overview" && (
                <div className={mobile ? "app-period" : "desktop-period"}>
                  <section className="analysis-section">
                    <div className="trend-panel">
                      <div className="section-heading">
                        <div>
                          <h2>
                            {chartStyle === "pie" ? "消耗占比" : "消耗趋势"}
                          </h2>
                          <span className="muted">
                            {rangeTitle} ·{" "}
                            {chartStyle === "pie"
                              ? "按模型汇总"
                              : granularity === "week"
                                ? "自然周，周一起始"
                                : `按${granularity === "hour" ? "小时" : "天"}汇总`}
                          </span>
                        </div>
                        {smallScreen ? (
                          <FilterSelect
                            label="计量单位"
                            value={unit}
                            onChange={(value) =>
                              setUnit(prefs.unit.parse(value))
                            }
                            options={[
                              { value: "usd", label: "USD" },
                              { value: "tokens", label: "Tokens" },
                            ]}
                          />
                        ) : (
                          <Segmented
                            label="计量单位"
                            value={unit}
                            onChange={setUnit}
                            options={[
                              { value: "usd", label: "USD" },
                              { value: "tokens", label: "Tokens" },
                            ]}
                          />
                        )}
                      </div>
                      <div className="chart-toolbar">
                        <span>
                          <i className={`chart-series-symbol ${chartStyle}`} />
                          {unit === "usd" ? "费用" : "总 Tokens"}
                        </span>
                        <div className="chart-controls">
                          <ChartStyleControl
                            value={chartStyle}
                            onChange={setChartStyle}
                          />
                          {chartStyle !== "pie" && (
                            <Segmented
                              label="时间粒度"
                              value={granularity}
                              onChange={setGranularity}
                              options={[
                                { value: "hour", label: "时" },
                                { value: "day", label: "天" },
                                { value: "week", label: "周" },
                              ]}
                            />
                          )}
                        </div>
                      </div>
                      {rangePending ? (
                        <div
                          className="usage-chart loading-panel"
                          role="status"
                        >
                          正在读取历史范围…
                        </div>
                      ) : view?.count ? (
                        <Suspense
                          fallback={
                            <div className="usage-chart loading-panel">
                              正在加载图表…
                            </div>
                          }
                        >
                          <UsageChart
                            points={unitView?.points ?? []}
                            breakdown={breakdown}
                            unit={unit}
                            granularity={granularity}
                            chartStyle={chartStyle}
                          />
                        </Suspense>
                      ) : (
                        <div className="usage-chart empty-chart">
                          <Search size={24} />
                          <span>所选范围内暂无用量</span>
                        </div>
                      )}
                      {!rangePending && chartStyle !== "pie" && view?.count ? (
                        <dl className="trend-insights">
                          <div>
                            <dt>峰值{bucketNames[granularity]}</dt>
                            <dd>
                              {insights.peak
                                ? `${localTime(
                                    insights.peak.at,
                                    granularity === "hour"
                                      ? {
                                          month: "2-digit",
                                          day: "2-digit",
                                          hour: "2-digit",
                                          hour12: false,
                                        }
                                      : { month: "2-digit", day: "2-digit" },
                                  )} · ${amount(insights.peak.value, unit)}`
                                : "N/A"}
                            </dd>
                          </div>
                          <div>
                            <dt>
                              活跃
                              {granularity === "hour"
                                ? "小时"
                                : bucketNames[granularity]}
                              数
                            </dt>
                            <dd>{insights.activeBuckets.toLocaleString()}</dd>
                          </div>
                          <div>
                            <dt>
                              {unit === "usd"
                                ? "单次平均费用"
                                : `单次平均 ${unitNames[unit]}`}
                            </dt>
                            <dd>{amount(insights.perRequest, unit)}</dd>
                          </div>
                        </dl>
                      ) : null}
                    </div>
                    <div className="model-panel">
                      <div className="section-heading">
                        <h2>模型分布</h2>
                        <span className="muted">
                          {unit === "usd" ? "USD" : "Tokens"}
                        </span>
                      </div>
                      <div className="model-donut overview-donut">
                        <Suspense fallback={<div className="usage-chart" />}>
                          <UsageChart
                            points={[]}
                            breakdown={breakdown}
                            unit={unit}
                            granularity={granularity}
                            chartStyle="pie"
                            donut
                          />
                        </Suspense>
                        <div className="model-donut-total" aria-hidden="true">
                          <span>
                            {unit === "tokens" ? "总 Tokens" : "费用"}
                          </span>
                          <strong>
                            {amount(totalSummary.hasKnown ? total : null, unit)}
                          </strong>
                        </div>
                      </div>
                      <div className="model-breakdown">
                        {breakdown
                          .filter(
                            (item) =>
                              item.count > 0 &&
                              item.summary.hasKnown &&
                              Number.isFinite(item.summary.value) &&
                              item.summary.value > 0,
                          )
                          .map((item) => (
                            <button
                              key={item.model}
                              title={`在统计报表中查看 ${modelLabel(item.model)}`}
                              onClick={() => {
                                setFilter(
                                  {
                                    days: filter.days,
                                    dateRange: filter.dateRange,
                                    all: filter.all,
                                    model: item.model,
                                    account: "all",
                                    search: "",
                                  },
                                  "reports",
                                );
                                navigate("reports");
                              }}
                            >
                              <div>
                                <span className="model-label">
                                  <i
                                    style={{
                                      background: modelColor(item.model),
                                    }}
                                  />
                                  {modelLabel(item.model)}
                                </span>
                                <strong>
                                  {amount(
                                    item.summary.hasKnown
                                      ? item.summary.value
                                      : null,
                                    unit,
                                  )}
                                </strong>
                              </div>
                              <div>
                                <span>
                                  {item.count.toLocaleString()} 次请求
                                </span>
                                <span>
                                  {`${((item.summary.value / total) * 100).toFixed(1)}%`}
                                </span>
                              </div>
                            </button>
                          ))}
                      </div>
                    </div>
                  </section>
                </div>
              )}
              {page === "reports" && (
                <>
                  {usageSummary && (
                    <UsageSummary
                      data={usageSummary}
                      label={`${rangeTitle}报表摘要`}
                      updating={summaryUpdating}
                    />
                  )}
                  {view && (
                    <ModelDistribution
                      view={view}
                      onModel={(model) => {
                        setFilter({ ...filter, model, search: "" }, "ledger");
                        navigate("ledger");
                      }}
                    />
                  )}
                  <ReportTable
                    data={view?.reportRows ?? []}
                    count={view?.count ?? 0}
                    accounts={snapshot.accounts}
                    dimension={reportDimension}
                    onDimension={setReportDimension}
                  />
                </>
              )}
              {page === "ledger" && (
                <LedgerTable
                  key={page}
                  records={records}
                  total={view?.count ?? 0}
                  pageIndex={view?.page ?? 0}
                  pageSize={recordPageSize}
                  onPage={changeRecordPage}
                  onPageSize={(next) => {
                    setRecordPage(0);
                    setRecordPageSize(next);
                  }}
                  sorting={recordSort}
                  onSorting={(next) => {
                    setRecordPage(0);
                    setRecordSort(next);
                  }}
                  columnOverrides={ledgerColumnOverrides}
                  onColumnOverrides={setLedgerColumnOverrides}
                  hasActiveFilters={
                    filter.account !== "all" ||
                    filter.model !== "all" ||
                    Boolean(filter.search) ||
                    Boolean(filter.dateRange) ||
                    Boolean(filter.all)
                  }
                  onResetFilters={() => setFilter(initialFilter)}
                  accounts={snapshot.accounts}
                  compactView={false}
                  search={filter.search}
                  onSearch={(search) => patchFilter({ search })}
                  onSelect={selectRecord}
                />
              )}
            </>
          )}
        </main>
      </div>
      <AccountRenameDialog
        target={accountToRename}
        pending={accountArchive.mutation.isPending}
        error={
          accountToRename && accountArchive.mutation.isError
            ? accountArchive.mutation.error.message
            : null
        }
        onClose={() => setAccountToRename(null)}
        onSave={(alias) => {
          if (!accountToRename) return;
          accountArchive.mutation.mutate(
            { id: accountToRename.id, alias },
            { onSuccess: () => setAccountToRename(null) },
          );
        }}
      />
      <AccountPlanDialog
        target={accountToPlan}
        pending={accountArchive.mutation.isPending}
        error={
          accountToPlan && accountArchive.mutation.isError
            ? accountArchive.mutation.error.message
            : null
        }
        onClose={() => setAccountToPlan(null)}
        onSave={(plan) => {
          if (!accountToPlan) return;
          accountArchive.mutation.mutate(
            { id: accountToPlan.id, plan },
            { onSuccess: () => setAccountToPlan(null) },
          );
        }}
      />
      <AccountMergeDialog
        account={accountToMerge}
        state={accountMerge.data}
        hiddenIds={accountArchive.data?.hidden ?? []}
        pending={accountMerge.mutation.isPending}
        error={
          accountMerge.mutation.isError
            ? accountMerge.mutation.error.message
            : null
        }
        onClose={() => setAccountToMerge(null)}
        onSave={(id, targetId) =>
          accountMerge.mutation.mutate(
            { id, targetId },
            {
              onSuccess: () => {
                setAccountToMerge(null);
                setFilter((current) => ({ ...current, account: "all" }));
                setRecordPage(0);
              },
            },
          )
        }
      />
      <AlertDialog.Root
        open={!!accountToHide}
        onOpenChange={(open) => {
          if (!open) setAccountToHide(null);
        }}
      >
        <AlertDialog.Portal>
          <AlertDialog.Backdrop className="account-confirm-backdrop" />
          <AlertDialog.Popup className="account-confirm">
            <AlertDialog.Title>删除账户</AlertDialog.Title>
            <AlertDialog.Description>
              从列表移除 {accountToHide?.name}，历史请求和统计仍保留。
            </AlertDialog.Description>
            {accountArchive.mutation.isError && (
              <p role="alert">{accountArchive.mutation.error.message}</p>
            )}
            <div>
              <AlertDialog.Close render={<Button variant="outline" />}>
                取消
              </AlertDialog.Close>
              <Button
                disabled={accountArchive.mutation.isPending}
                onClick={() => {
                  if (accountToHide)
                    accountArchive.mutation.mutate(
                      { id: accountToHide.id, hidden: true },
                      { onSuccess: () => setAccountToHide(null) },
                    );
                }}
              >
                <Trash2 size={16} />
                删除
              </Button>
            </div>
          </AlertDialog.Popup>
        </AlertDialog.Portal>
      </AlertDialog.Root>
      <nav className="mobile-tabbar" aria-label="底部导航">
        {[
          { ...primaryPages[0], icon: Home },
          ...primaryPages.slice(1),
          pages[3],
        ].map((item, index) => (
          <button
            key={item.id}
            aria-label={item.name}
            aria-current={page === item.id ? "page" : undefined}
            className={page === item.id ? "active" : ""}
            onClick={() => navigate(item.id)}
          >
            <item.icon size={22} strokeWidth={page === item.id ? 2.2 : 1.8} />
            <span>{["首页", "统计", "明细", "关于"][index]}</span>
          </button>
        ))}
      </nav>
      <Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
        <SheetContent side="left" className="mobile-nav-sheet">
          <SheetHeader className="sr-only">
            <SheetTitle>导航</SheetTitle>
            <SheetDescription>账本视图</SheetDescription>
          </SheetHeader>
          {nav}
        </SheetContent>
      </Sheet>
      <Sheet
        open={!!selected}
        onOpenChange={(open) => {
          if (!open) setSelected(null);
        }}
      >
        <SheetContent
          side={mobile ? "bottom" : "right"}
          className="detail-sheet"
          finalFocus={requestReturnFocus}
        >
          <SheetHeader>
            <span className="detail-eyebrow">
              <FileText size={16} />
              请求明细
            </span>
            <SheetTitle>
              {selected ? modelLabel(selected.model) : "请求"}
            </SheetTitle>
            <SheetDescription className="sr-only">
              请求用量与费用
            </SheetDescription>
          </SheetHeader>
          {selected && (
            <div className="detail-body">
              <div className="detail-amount">
                {formatUsd(selected.usd)}
                <span>费用</span>
              </div>
              <dl className="details-list">
                <dt>时间</dt>
                <dd>
                  {localTime(selected.occurredAt, {
                    year: "numeric",
                    hour: "2-digit",
                    minute: "2-digit",
                    second: "2-digit",
                    hour12: false,
                  })}
                </dd>
                <dt>账户</dt>
                <dd>
                  {snapshot?.accounts.find((a) => a.id === selected.accountId)
                    ?.name ?? selected.accountId}
                </dd>
                {selected.details && (
                  <>
                    <dt>请求模型</dt>
                    <dd>{selected.details.requestedModel ?? "N/A"}</dd>
                    {selected.details.sentModel !==
                      selected.details.requestedModel && (
                      <>
                        <dt>发送模型</dt>
                        <dd>{selected.details.sentModel ?? "N/A"}</dd>
                      </>
                    )}
                    {selected.details.responseModel && (
                      <>
                        <dt>响应模型</dt>
                        <dd>{selected.details.responseModel}</dd>
                      </>
                    )}
                    <dt>推理强度</dt>
                    <dd>
                      {(selected.details.requestedReasoningEffort ??
                      selected.details.reasoningEffort) ? (
                        (selected.details.requestedReasoningEffort ??
                        selected.details.reasoningEffort)
                      ) : (
                        <span className="faint-na">N/A</span>
                      )}
                    </dd>
                    {selected.details.requestedReasoningEffort &&
                      selected.details.reasoningEffort &&
                      selected.details.requestedReasoningEffort !==
                        selected.details.reasoningEffort && (
                        <>
                          <dt>实际推理强度</dt>
                          <dd>{selected.details.reasoningEffort}</dd>
                        </>
                      )}
                    {selected.details.firstTokenMs !== null && (
                      <>
                        <dt>首 Token 延迟</dt>
                        <dd>
                          {formatLatencyMs(selected.details.firstTokenMs)}
                        </dd>
                      </>
                    )}
                    {selected.details.durationMs !== null && (
                      <>
                        <dt>总耗时</dt>
                        <dd>{formatLatencyMs(selected.details.durationMs)}</dd>
                      </>
                    )}
                    {(() => {
                      const tps = recordTps(
                        selected.output,
                        selected.details.durationMs,
                      );
                      return (
                        tps !== null && (
                          <>
                            <dt>生成速度</dt>
                            <dd>{formatTps(tps)}</dd>
                          </>
                        )
                      );
                    })()}
                  </>
                )}
                <dt>速度档</dt>
                <dd>
                  {selected.tier === "unknown" ? (
                    <span className="faint-na">N/A</span>
                  ) : selected.tier === "priority" ? (
                    "Priority"
                  ) : selected.tier === "flex" ? (
                    "Flex"
                  ) : (
                    "Standard"
                  )}
                </dd>
                <dt>来源 ID</dt>
                <dd>
                  {selected.sourceId || <span className="faint-na">N/A</span>}
                </dd>
                <dt>源记录 ID</dt>
                <dd>
                  {selected.sourceRecordId || (
                    <span className="faint-na">N/A</span>
                  )}
                </dd>
                <dt>网关成本</dt>
                <dd>
                  {selected.gatewayCost == null ? (
                    <span className="faint-na">N/A</span>
                  ) : (
                    formatUsd(selected.gatewayCost)
                  )}
                </dd>
                <dt>网关计费</dt>
                <dd>
                  {selected.gatewayBilled == null ? (
                    <span className="faint-na">N/A</span>
                  ) : (
                    formatUsd(selected.gatewayBilled)
                  )}
                </dd>
              </dl>
              <h3>Token 拆分</h3>
              <dl className="details-list tokens-list">
                <dt>普通输入</dt>
                <dd>
                  {selected.input === null
                    ? "N/A"
                    : selected.input.toLocaleString()}
                </dd>
                <dt>缓存读取</dt>
                <dd className="cache-text">
                  {selected.cacheRead === null
                    ? "N/A"
                    : selected.cacheRead.toLocaleString()}
                </dd>
                <dt>缓存写入</dt>
                <dd>
                  {selected.cacheWrite === null
                    ? "N/A"
                    : selected.cacheWrite.toLocaleString()}
                </dd>
                <dt>输出</dt>
                <dd>
                  {selected.output === null
                    ? "N/A"
                    : selected.output.toLocaleString()}
                </dd>
                <dt>总计</dt>
                <dd>
                  <strong>
                    {selectedTokenSummary?.hasKnown
                      ? compact(selectedTokenSummary.value)
                      : "N/A"}
                  </strong>
                </dd>
                <dt>缓存命中率</dt>
                <dd>{formatPercent(cacheHitRate(selected))}</dd>
              </dl>
              {snapshot?.mode === "demo" && (
                <span className="detail-footnote">
                  演示数据，不代表真实扣费。
                </span>
              )}
            </div>
          )}
        </SheetContent>
      </Sheet>
      <Sheet
        open={!!selectedAccount}
        onOpenChange={(open) => {
          if (!open) setSelectedAccount(null);
        }}
      >
        <SheetContent
          side={mobile ? "bottom" : "right"}
          className="detail-sheet"
        >
          <SheetHeader>
            <span className="detail-eyebrow">
              <Wallet size={16} />
              账户额度
            </span>
            <SheetTitle>{selectedAccount?.name}</SheetTitle>
            <SheetDescription>
              {[
                selectedAccount && planBadge(selectedAccount)?.label,
                selectedAccount?.shared ? "共享账户" : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </SheetDescription>
          </SheetHeader>
          {selectedAccount && snapshot && (
            <div className="detail-body">
              {hasDetailQuota(selectedAccount) ? (
                <>
                  <div className="account-detail-windows">
                    {detailWindows.map(
                      ({ key, label, window, waiting, unopened, platform }) => (
                        <QuotaBar
                          key={key}
                          window={window}
                          platform={platform}
                          label={
                            key === "sevenDayFable"
                              ? "Fable 周额度"
                              : `${label} 窗口`
                          }
                          asOf={quotaAsOf}
                          waiting={waiting}
                          unopened={unopened}
                        />
                      ),
                    )}
                    {!detailWindows.length &&
                      !hasAccountCredits(selectedAccount) && (
                        <span className="muted">额度 N/A</span>
                      )}
                  </div>
                  <dl className="details-list">
                    <dt>额度更新于</dt>
                    <dd>
                      {localTime(selectedAccount.sampledAt, {
                        hour: "2-digit",
                        minute: "2-digit",
                        hour12: false,
                      })}
                    </dd>
                    {hasAccountCredits(selectedAccount) &&
                      selectedAccount.credits && (
                        <>
                          <dt>Credits 余额</dt>
                          <dd
                            title={
                              creditsBalanceExact(selectedAccount.credits) ??
                              undefined
                            }
                          >
                            {formatCreditsBalance(selectedAccount.credits)}
                          </dd>
                        </>
                      )}
                    <dt>{detailPool}7d 重置</dt>
                    <dd>
                      {!selectedAccount.sevenDay
                        ? "N/A"
                        : quotaState(selectedAccount.sevenDay, quotaAsOf) ===
                            "expired"
                          ? "N/A"
                          : selectedAccount.sevenDay.resetsAt
                            ? localTime(
                                quotaResetMinute(
                                  selectedAccount.sevenDay.resetsAt,
                                ),
                                {
                                  hour: "2-digit",
                                  minute: "2-digit",
                                  hour12: false,
                                },
                              )
                            : "N/A"}
                    </dd>
                    {detailWindows.some(
                      ({ key, waiting, unopened }) =>
                        key === "fiveHour" && !waiting && !unopened,
                    ) && (
                      <>
                        <dt>{detailPool}5h 周期费用</dt>
                        <dd>
                          {windowAmount(
                            selectedAccount.fiveHour,
                            "usd",
                            quotaAsOf,
                          )}
                        </dd>
                        {quotaForecastDetailParts(
                          selectedAccount.fiveHour,
                          quotaAsOf,
                          true,
                        ) && (
                          <>
                            <dt>{detailPool}5h 用量预测</dt>
                            <dd>
                              <DetailForecastValue
                                window={selectedAccount.fiveHour}
                                asOf={quotaAsOf}
                                shortWindow
                              />
                            </dd>
                          </>
                        )}
                      </>
                    )}
                    <dt>{detailPool}7d 周期费用</dt>
                    <dd>
                      {windowAmount(selectedAccount.sevenDay, "usd", quotaAsOf)}
                    </dd>
                    {quotaForecastDetailParts(
                      selectedAccount.sevenDay,
                      quotaAsOf,
                    ) && (
                      <>
                        <dt>{detailPool}7d 用量预测</dt>
                        <dd>
                          <DetailForecastValue
                            window={selectedAccount.sevenDay}
                            asOf={quotaAsOf}
                          />
                        </dd>
                      </>
                    )}
                    {(!smallScreen ||
                      showQuotaEstimate(
                        selectedAccount.sevenDay,
                        quotaAsOf,
                      )) && (
                      <>
                        <dt>{detailPool}7d 预估费用</dt>
                        <dd>
                          {estimateAmount(
                            selectedAccount.sevenDay,
                            "usd",
                            quotaAsOf,
                          )}
                        </dd>
                        {!selectedAccount.shared && (
                          <>
                            <dt>{detailPool}7d 费用预估依据</dt>
                            <dd>
                              {estimateDescription(selectedAccount.sevenDay)}
                            </dd>
                          </>
                        )}
                      </>
                    )}
                    {/* Claude 池与 Gemini 池的行同序：重置、5h 费用、7d 费用与预估。 */}
                    {selectedAccount.sevenDayThirdParty &&
                      detailWindows.some(
                        ({ key, waiting, unopened }) =>
                          key === "sevenDayThirdParty" && !waiting && !unopened,
                      ) && (
                        <>
                          <dt>Claude 7d 重置</dt>
                          <dd>
                            {selectedAccount.sevenDayThirdParty.resetsAt
                              ? localTime(
                                  quotaResetMinute(
                                    selectedAccount.sevenDayThirdParty.resetsAt,
                                  ),
                                  {
                                    hour: "2-digit",
                                    minute: "2-digit",
                                    hour12: false,
                                  },
                                )
                              : "N/A"}
                          </dd>
                        </>
                      )}
                    {detailWindows.some(
                      ({ key, waiting, unopened }) =>
                        key === "fiveHourThirdParty" && !waiting && !unopened,
                    ) && (
                      <>
                        <dt>Claude 5h 周期费用</dt>
                        <dd>
                          {windowAmount(
                            selectedAccount.fiveHourThirdParty ?? null,
                            "usd",
                            quotaAsOf,
                          )}
                        </dd>
                        {quotaForecastDetailParts(
                          selectedAccount.fiveHourThirdParty,
                          quotaAsOf,
                          true,
                        ) && (
                          <>
                            <dt>Claude 5h 用量预测</dt>
                            <dd>
                              <DetailForecastValue
                                window={selectedAccount.fiveHourThirdParty}
                                asOf={quotaAsOf}
                                shortWindow
                              />
                            </dd>
                          </>
                        )}
                      </>
                    )}
                    {selectedAccount.sevenDayThirdParty &&
                      detailWindows.some(
                        ({ key, waiting, unopened }) =>
                          key === "sevenDayThirdParty" && !waiting && !unopened,
                      ) && (
                        <>
                          <dt>Claude 7d 周期费用</dt>
                          <dd>
                            {windowAmount(
                              selectedAccount.sevenDayThirdParty,
                              "usd",
                              quotaAsOf,
                            )}
                          </dd>
                          {quotaForecastDetailParts(
                            selectedAccount.sevenDayThirdParty,
                            quotaAsOf,
                          ) && (
                            <>
                              <dt>Claude 7d 用量预测</dt>
                              <dd>
                                <DetailForecastValue
                                  window={selectedAccount.sevenDayThirdParty}
                                  asOf={quotaAsOf}
                                />
                              </dd>
                            </>
                          )}
                          <dt>Claude 7d 预估费用</dt>
                          <dd
                            title={estimateDescription(
                              selectedAccount.sevenDayThirdParty,
                              "usd",
                              Boolean(selectedAccount.shared),
                            )}
                          >
                            {estimateAmount(
                              selectedAccount.sevenDayThirdParty,
                              "usd",
                              quotaAsOf,
                            )}
                          </dd>
                        </>
                      )}
                    {detailWindows.some(
                      // 等待新快照时上一周期的重置时间和费用已不适用。
                      ({ key, waiting }) => key === "sevenDayFable" && !waiting,
                    ) &&
                      selectedAccount.sevenDayFable && (
                        <>
                          <dt>Fable 重置</dt>
                          <dd>
                            {selectedAccount.sevenDayFable.resetsAt
                              ? localTime(
                                  quotaResetMinute(
                                    selectedAccount.sevenDayFable.resetsAt,
                                  ),
                                  {
                                    hour: "2-digit",
                                    minute: "2-digit",
                                    hour12: false,
                                  },
                                )
                              : "N/A"}
                          </dd>
                          <dt>Fable 周期费用</dt>
                          <dd>
                            {windowAmount(
                              selectedAccount.sevenDayFable,
                              "usd",
                              quotaAsOf,
                            )}
                          </dd>
                          {quotaForecastDetailParts(
                            selectedAccount.sevenDayFable,
                            quotaAsOf,
                          ) && (
                            <>
                              <dt>Fable 用量预测</dt>
                              <dd>
                                <DetailForecastValue
                                  window={selectedAccount.sevenDayFable}
                                  asOf={quotaAsOf}
                                />
                              </dd>
                            </>
                          )}
                          <dt>Fable 预估费用</dt>
                          <dd
                            title={estimateDescription(
                              selectedAccount.sevenDayFable,
                              "usd",
                              Boolean(selectedAccount.shared),
                            )}
                          >
                            {estimateAmount(
                              selectedAccount.sevenDayFable,
                              "usd",
                              quotaAsOf,
                            )}
                          </dd>
                        </>
                      )}
                    {detailWindows.some(({ key }) => key === "monthly") &&
                      selectedAccount.monthly && (
                        <>
                          <dt>
                            {monthlyQuotaLabel(selectedAccount.platform)} 重置
                          </dt>
                          <dd>
                            {selectedAccount.monthly.resetsAt
                              ? localTime(
                                  quotaResetMinute(
                                    selectedAccount.monthly.resetsAt,
                                  ),
                                  {
                                    month: "2-digit",
                                    day: "2-digit",
                                    hour: "2-digit",
                                    minute: "2-digit",
                                    hour12: false,
                                  },
                                )
                              : "N/A"}
                          </dd>
                          <dt>
                            {monthlyQuotaLabel(selectedAccount.platform)}{" "}
                            周期费用
                          </dt>
                          <dd>
                            {windowAmount(
                              selectedAccount.monthly,
                              "usd",
                              quotaAsOf,
                            )}
                          </dd>
                          {quotaForecastDetailParts(
                            selectedAccount.monthly,
                            quotaAsOf,
                          ) && (
                            <>
                              <dt>
                                {monthlyQuotaLabel(selectedAccount.platform)}{" "}
                                用量预测
                              </dt>
                              <dd>
                                <DetailForecastValue
                                  window={selectedAccount.monthly}
                                  asOf={quotaAsOf}
                                />
                              </dd>
                            </>
                          )}
                          <dt>
                            {monthlyQuotaLabel(selectedAccount.platform)}{" "}
                            预估费用
                          </dt>
                          <dd
                            title={estimateDescription(
                              selectedAccount.monthly,
                              "usd",
                              Boolean(selectedAccount.shared),
                            )}
                          >
                            {estimateAmount(
                              selectedAccount.monthly,
                              "usd",
                              quotaAsOf,
                            )}
                          </dd>
                        </>
                      )}
                    {selectedAccount.shared && (
                      <>
                        <dt>预估费用说明</dt>
                        <dd>共享账户含未采集的外部消费，不推算整周期金额</dd>
                      </>
                    )}
                  </dl>
                </>
              ) : (
                <p>还没有收到这个账户的额度数据。</p>
              )}
              <Button
                variant="outline"
                className="detail-action-button"
                onClick={() => {
                  openAccountRequests(selectedAccount.id);
                  setSelectedAccount(null);
                }}
              >
                查看账户请求 <ArrowRight size={15} />
              </Button>
            </div>
          )}
        </SheetContent>
      </Sheet>
    </div>
  );
}
