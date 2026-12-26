// Median and worst of every number over the runs of each scenario, next to the baseline.
import { analyze, median, METRICS, type MetricDef } from "./analyze.ts";
import type { Metrics, RunFile } from "./types.ts";

export type Cell = { median: number | null; worst: number | null; /** Runs in which the number exists. */ n: number };
export type ScenarioSummary = { label: string; measured: number; notMeasured: number; metrics: Record<string, Cell> };
export type Summary = {
  scenarios: ScenarioSummary[];
  runs: { id: string; label: string; status: string; error: string | null; commit: string; images: string; measured: boolean }[];
};

export function cell(def: MetricDef, runs: Metrics[]): Cell {
  const xs = runs.map((r) => r[def.key]).filter((x): x is number => typeof x === "number");
  if (!xs.length) return { median: null, worst: null, n: 0 };
  return { median: median(xs), worst: xs.reduce((a, b) => (def.worst === "max" ? Math.max(a, b) : Math.min(a, b))), n: xs.length };
}

/** Numbers are worked out again from the recorded data, so a corrected definition also reaches older runs. */
export function summarize(files: RunFile[], order: string[]): Summary {
  const rows = files.map((f) => {
    const measured = (f.status === "complete" || f.status === "limit") && f.raw !== null;
    return { f, metrics: measured ? (analyze(f.raw!, f.times)?.metrics ?? null) : null };
  });
  const rank = (label: string) => {
    const i = order.indexOf(label.split(" ")[0]!);
    return i < 0 ? order.length : i;
  };
  const labels = [...new Set(files.map((f) => f.label))].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  return {
    scenarios: labels.map((label) => {
      const own = rows.filter((r) => r.f.label === label);
      const metrics = own.flatMap((r) => (r.metrics ? [r.metrics] : []));
      return {
        label, measured: metrics.length, notMeasured: own.length - metrics.length,
        metrics: Object.fromEntries(METRICS.map((d) => [d.key, cell(d, metrics)])),
      };
    }),
    runs: rows.map(({ f, metrics }) => ({
      id: f.id, label: f.label, status: f.status, error: f.error, measured: metrics !== null,
      commit: `${String(f.build.commit ?? "?").slice(0, 9)}${f.build.dirty ? "+changes" : ""}`,
      images: [...new Set(Object.values((f.build.images ?? {}) as Record<string, string>))].map((x) => x.slice(7, 15)).sort().join(" "),
    })),
  };
}

const show = (x: number | null, unit: string) => {
  if (x === null) return "-";
  const n = Number.isInteger(x) && unit === "" ? String(x) : x.toFixed(unit === "s" ? 2 : 1);
  return unit ? `${n} ${unit}` : n;
};

export function toMarkdown(s: Summary): string {
  const base = s.scenarios.find((x) => x.label === "baseline");
  const out = ["# Chaos runs", "", "| Scenario | Runs measured | Aborted or failed |", "|---|---|---|",
    ...s.scenarios.map((x) => `| ${x.label} | ${x.measured} | ${x.notMeasured} |`), ""];
  for (const x of s.scenarios) {
    out.push(`## ${x.label}`, "");
    if (!x.measured) {
      out.push("No run was measured.", "");
      continue;
    }
    out.push(`Runs: ${x.measured}. "In n" is given where a number exists in fewer runs than that.`, "",
      "| | Median | Worst | Baseline median | Baseline worst |", "|---|---|---|---|---|");
    for (const d of METRICS) {
      const c = x.metrics[d.key]!;
      const b = base?.metrics[d.key];
      if (!c.n && !b?.n) continue;
      const some = c.n && c.n < x.measured ? ` (in ${c.n})` : "";
      out.push(`| ${d.label} | ${show(c.median, d.unit)}${some} | ${show(c.worst, d.unit)} | ${show(b?.median ?? null, d.unit)} | ${show(b?.worst ?? null, d.unit)} |`);
    }
    out.push("");
  }
  out.push("## Every run", "", "| Run | Status | Commit | Images | Error |", "|---|---|---|---|---|",
    ...s.runs.map((r) => `| ${r.id} | ${r.status} | ${r.commit} | ${r.images} | ${(r.error ?? "").replace(/[|\n]/g, " ").slice(0, 200)} |`), "");
  return out.join("\n");
}
