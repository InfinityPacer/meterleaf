import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { LedgerRecord } from "../src/shared/report";
import { ReportTable } from "../src/web/components/ReportTable";
import { createDemoLedger } from "../src/web/demo/ledger";
import { aggregateReport } from "../src/web/lib/report";

const snapshot = createDemoLedger();

function renderReport() {
  return renderToStaticMarkup(
    <ReportTable
      data={aggregateReport(snapshot.records.slice(0, 4), "model")}
      count={4}
      accounts={snapshot.accounts}
      dimension="model"
      onDimension={() => {}}
    />,
  );
}

test("mobile report headers expose the four sortable summary fields", () => {
  const html = renderReport();
  const headers =
    html.match(/<div class="mobile-report-columns">[\s\S]*?<\/div>/)?.[0] ?? "";

  expect(headers.match(/<button/g) ?? []).toHaveLength(4);
  expect(headers).toContain("模型");
  expect(headers).toContain("请求数");
  expect(headers).toContain("Tokens");
  expect(headers).toContain("费用");
  expect(headers).not.toContain("USD 估值");
  expect(headers).not.toContain("订阅等价");
  expect(headers).not.toContain("标准 API");
  expect(headers.match(/data-sort-direction=/g) ?? []).toHaveLength(4);
  expect(headers).toContain('data-sort-direction="asc"');
  expect(headers.match(/<svg/g) ?? []).toHaveLength(4);
});

test("report menu keeps every supported sorting field", () => {
  const html = renderReport();

  for (const label of [
    "分组",
    "总 Tokens",
    "输入",
    "缓存读取",
    "缓存写入",
    "输出",
    "请求数",
    "费用",
  ]) {
    expect(html).toContain(label);
  }
  expect(html).not.toContain("USD 估值");
  expect(html).not.toContain("Credits 估值");
  expect(html).not.toContain("Credits");
  expect(html).not.toContain("订阅等价");
  expect(html).not.toContain("标准 API");
});

test("performance mode renders latency and weighted TPS columns with mobile summary", () => {
  const html = renderToStaticMarkup(
    <ReportTable
      data={aggregateReport(snapshot.records.slice(0, 6), "model")}
      count={6}
      accounts={snapshot.accounts}
      dimension="model"
      onDimension={() => {}}
      mode="performance"
    />,
  );

  for (const label of [
    "有效样本",
    "平均首字延迟",
    "平均总耗时",
    "生成速度",
    "tok/s",
  ]) {
    expect(html).toContain(label);
  }
  const headers =
    html.match(/<div class="mobile-report-columns">[\s\S]*?<\/div>/)?.[0] ?? "";
  expect(headers).toContain("样本");
  expect(headers).toContain("首字");
  expect(headers).toContain("速度");
});

function makeRecord(
  id: string,
  model: string,
  timing?: { durationMs: number | null; firstTokenMs: number | null },
): LedgerRecord {
  const base = snapshot.records[0]!;
  return {
    ...base,
    id,
    model,
    details: timing
      ? {
          ...base.details!,
          requestedModel: model,
          sentModel: model,
          responseModel: model,
          durationMs: timing.durationMs,
          firstTokenMs: timing.firstTokenMs,
        }
      : undefined,
  };
}

test("performance mode hides rows with no performance samples and totals only visible rows", () => {
  const records: LedgerRecord[] = [
    makeRecord("c1", "claude-opus-5-5", {
      durationMs: 2000,
      firstTokenMs: 500,
    }),
    makeRecord("g1", "gemini-4-neon", {
      durationMs: 4000,
      firstTokenMs: null,
    }),
    makeRecord("g2", "gemini-4-neon"),
    makeRecord("s1", "gpt-6.1-sol"),
    makeRecord("s2", "gpt-6.1-sol"),
  ];
  const grouped = aggregateReport(records, "model");

  const perfHtml = renderToStaticMarkup(
    <ReportTable
      data={grouped}
      count={records.length}
      accounts={[]}
      dimension="model"
      onDimension={() => {}}
      mode="performance"
    />,
  );

  expect(perfHtml).toContain("Claude Opus 5.5");
  expect(perfHtml).toContain("Gemini 4 Neon");
  expect(perfHtml).not.toContain("GPT 6.1 Sol");
  expect(perfHtml).toContain("3 次请求");
  const tfoot = perfHtml.match(/<tfoot>[\s\S]*?<\/tfoot>/)?.[0] ?? "";
  expect(tfoot).toContain("合计");
  expect(tfoot).toContain("2 / 3");
  expect(tfoot).not.toContain("2 / 5");

  const usageHtml = renderToStaticMarkup(
    <ReportTable
      data={grouped}
      count={records.length}
      accounts={[]}
      dimension="model"
      onDimension={() => {}}
      mode="usage"
    />,
  );
  expect(usageHtml).toContain("GPT 6.1 Sol");
  expect(usageHtml).toContain("5 次请求");
});

test("performance mode keeps first-token-only rows and omits footer when one row remains", () => {
  const records: LedgerRecord[] = [
    makeRecord("f1", "claude-opus-5-5", {
      durationMs: null,
      firstTokenMs: 650,
    }),
    makeRecord("s1", "gpt-6.1-sol"),
  ];
  const html = renderToStaticMarkup(
    <ReportTable
      data={aggregateReport(records, "model")}
      count={records.length}
      accounts={[]}
      dimension="model"
      onDimension={() => {}}
      mode="performance"
    />,
  );

  expect(html).toContain("Claude Opus 5.5");
  expect(html).toContain("0.65 s");
  expect(html).not.toContain("GPT 6.1 Sol");
  expect(html).toContain("1 次请求");
  expect(html).not.toContain("<tfoot>");
});

test("performance mode shows empty state when no group has performance samples", () => {
  const records: LedgerRecord[] = [
    makeRecord("s1", "gpt-6.1-sol"),
    makeRecord("s2", "gpt-6.1-sol"),
  ];
  const html = renderToStaticMarkup(
    <ReportTable
      data={aggregateReport(records, "model")}
      count={records.length}
      accounts={[]}
      dimension="model"
      onDimension={() => {}}
      mode="performance"
    />,
  );

  expect(html).toContain("没有可汇总的响应性能数据");
  expect(html).toContain("0 次请求");
  expect(html).not.toContain("GPT 6.1 Sol");
  expect(html).not.toContain("<table");
  expect(html).not.toContain("pagination");
});
