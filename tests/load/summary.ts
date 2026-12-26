// The results directory as one table per series, plus the two extra measurements.
import { firstBroken, type Judged, type PhaseMetrics, type StepFile } from "./analyze.ts";

export type AnyFile = StepFile | (Record<string, any> & { kind: "redis-full" | "compression"; id: string; status: string; error: string | null });

export function summarize(files: AnyFile[]) {
  const steps = files.filter((f): f is StepFile => f.kind === "step");
  const complete = steps.filter((s) => s.status === "complete");
  const names = [...new Set(complete.map((s) => `${s.series}|${s.cpu}|${s.mix}`))];
  return {
    schema: 1,
    series: names.map((name) => {
      const own = complete.filter((s) => `${s.series}|${s.cpu}|${s.mix}` === name).sort((a, b) => a.monitors - b.monitors);
      const { series, cpu, mix } = own[0]!;
      return { series, cpu, mix, firstPipeline: firstBroken(own, "pipeline"), firstApi: firstBroken(own, "api"), steps: own };
    }),
    // Never dropped: a run that failed is part of the result.
    notMeasured: files.filter((f) => f.status !== "complete").map((f) => ({ id: f.id, kind: f.kind, status: f.status, error: f.error })),
    redisFull: files.filter((f) => f.kind === "redis-full" && f.status === "complete") as Record<string, any>[],
    compression: files.filter((f) => f.kind === "compression" && f.status === "complete") as Record<string, any>[],
  };
}
export type Summary = ReturnType<typeof summarize>;

const n = (x: unknown, digits = 1) => (typeof x === "number" && Number.isFinite(x) ? String(Math.round(x * 10 ** digits) / 10 ** digits) : "-");
const cell = (s: string) => s.replace(/\|/g, "\\|");
const table = (head: string[], rows: string[][]) => [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...rows.map((r) => `| ${r.map(cell).join(" | ")} |`), ""];
const says = (j: Judged[]) => j.map((b) => `${b.label}: ${n(b.value, 2)} (limit ${b.limit})`).join("; ");
const first = (what: string, f: ReturnType<typeof firstBroken>) =>
  f ? `- ${what}: first broken at **${f.monitors} monitors**, ${f.phase === "quiet" ? "without" : "with"} visitors. ${says(f.broken)}.` : `- ${what}: no limit broken in the sizes measured.`;

export function toMarkdown(s: Summary): string {
  const out = [
    "# Load test", "",
    "Measured on a laptop with Docker: one of its cores is not a Lightsail vCPU, so sizes and times are not production's.",
    "burst: 2 CPUs for all production services together. floor: 0.4 CPU, the plan's guaranteed minimum. Memory: 1,460 MB together, no swap.",
    "The history before the first step is synthetic. Memory needed leaves out the page cache.", "",
  ];
  for (const x of s.series) {
    out.push(`## ${x.cpu}, ${x.mix === "60" ? "every monitor each 60 s" : "10% each 30 s, 70% 60 s, 20% 300 s"} (${x.series})`, "",
      first("Checks and alerts", x.firstPipeline), first("API", x.firstApi), "");
    const phases = x.steps.flatMap((st) => st.phases.map((p) => ({ st, p: p as PhaseMetrics })));
    out.push(...table(
      ["Monitors", "Checks/min", "Visitors", "Delay p50 / p99 / max, s", "Missed", "Closed p99, s", "Skipped: cap / host", "Alert p95, s", "Lag max, s", "API p50 / p95 / p99, s", "API errors", "CPU mean", "Memory needed, MB", "Broken"],
      phases.map(({ st, p }) => [
        String(st.monitors), n(st.checksPerMinute, 0), p.phase === "quiet" ? "no" : "yes",
        `${n(p.rounds.delay.p50)} / ${n(p.rounds.delay.p99)} / ${n(p.rounds.delay.max)}`, `${p.rounds.missed} of ${p.rounds.expected}`, n(p.rounds.verdict.p99, 2),
        `${p.checks.concurrencyCap} / ${p.checks.hostCap}`, `${n(p.alerts.wait.p95)} (${p.alerts.queued}, ${p.alerts.notReceived} not received)`, n(p.stream.lagMaxS),
        p.api ? `${n(p.api.all.p50, 2)} / ${n(p.api.all.p95, 2)} / ${n(p.api.all.p99, 2)}` : "-", p.api ? `${p.api.all.errors} of ${p.api.all.n}` : "-",
        n(p.resources.shared?.cpuMean, 2), n(p.resources.shared?.neededMaxMb, 0), (st.judged[p.phase] ?? []).filter((j) => j.ok === false).map((j) => j.key).join(", ") || "none",
      ])));

    const withApi = phases.filter(({ p }) => p.api);
    const routes = [...new Set(withApi.flatMap(({ p }) => Object.keys(p.api!.routes)))].sort();
    if (routes.length) {
      out.push("API p50 / p95 / p99 per route, s (errors); bold is slow (p95 over 1 s):", "",
        ...table(["Route", ...withApi.map(({ st }) => String(st.monitors))], routes.map((r) => [r, ...withApi.map(({ p }) => {
          const v = p.api!.routes[r];
          if (!v) return "-";
          const text = `${n(v.p50, 2)} / ${n(v.p95, 2)} / ${n(v.p99, 2)}${v.errors ? ` (${v.errors})` : ""}`;
          return p.api!.slow.includes(r) ? `**${text}**` : text;
        })])));
    }
    const services = [...new Set(phases.flatMap(({ p }) => Object.keys(p.resources)))].sort((a, b) => Number(b === "shared") - Number(a === "shared") || a.localeCompare(b));
    out.push("CPUs used on average / most memory needed, MB:", "",
      ...table(["Service", ...phases.map(({ st, p }) => `${st.monitors}${p.phase === "visitors" ? " +visitors" : ""}`)],
        services.map((name) => [name, ...phases.map(({ p }) => `${n(p.resources[name]?.cpuMean, 2)} / ${n(p.resources[name]?.neededMaxMb, 0)}`)])));
    const last = phases.at(-1);
    if (last?.p.statements) {
      out.push(`Statements with the longest total time, ${last.st.monitors} monitors, ${last.p.phase} phase:`, "",
        ...table(["Role", "Calls", "Total, s", "Mean, ms", "Reading, s", "Statement"],
          last.p.statements.top.slice(0, 8).map((q) => [q.role, String(q.calls), n(q.ms / 1000), n(q.meanMs, 2), n(q.readMs / 1000), q.query.slice(0, 110)])));
    }
    out.push("Growth before compression (compression starts after 3 days):", "",
      ...table(["Monitors", "Results a day", "Results, MB a day", "Rounds, MB a day", "WAL, MB per phase"], x.steps.map((st) => {
        const g = st.growthPerDay as { results: number; resultsMb: number; roundsMb: number } | undefined;
        return [String(st.monitors), n(g?.results, 0), n(g?.resultsMb, 0), n(g?.roundsMb, 0), st.phases.map((p) => n(p.walMb, 0)).join(" / ")];
      })));
  }
  for (const r of s.redisFull) {
    out.push(`## Redis without evaluators (${r.id})`, "", ...table(["Monitors", "Bytes per entry", "Entries/min", "128 MB full after, h", "First stop"],
      (r.sizes as any[]).map((x) => [String(x.monitors), String(x.bytesPerEntry.usedMemory), n(x.entriesPerMinute, 0), n(x.until128Mb.hours.memory), x.until128Mb.first])),
    `Full Redis (maxmemory ${n(r.maxmemory / 1024 / 1024)} MB for this part only): ${r.recoveredByItself ? "recovered by itself" : "did NOT recover by itself within 10 minutes"} after the evaluators started. ` +
      `Rounds missed: ${r.rounds.missed} of ${r.rounds.expected}, without a verdict: ${r.rounds.notClosed}. ` +
      `Wrong passwords before a 429: ${r.wrongPasswords.before.firstRefused ?? "never"} normally, ${r.wrongPasswords.full.firstRefused ?? "never"} when full.`, "",
    ...table(["When", "Login", "Monitors list", "Live stream ready", "Test alert", "Alert delivered after, s"],
      (r.behaviour as any[]).map((b) => [b.when, ...[b.login, b.monitors, b.liveReady, b.testAlert].map((p) => (p ? `${p.status || "no answer"}, ${p.ms} ms` : "-")), b.testAlert.arrivedMs === null ? "-" : n(b.testAlert.arrivedMs / 1000)])));
  }
  for (const c of s.compression) {
    out.push(`## Compression of one day, synthetic data (${c.id})`, "", ...table(["Table", "Rows", "Before, MB", "After, MB", "Ratio", "Bytes per row"],
      Object.entries(c.tables as Record<string, any>).map(([t, x]) => [t, String(x.rows), n(x.beforeBytes / 1e6), n(x.afterBytes / 1e6), n(x.ratio), `${x.bytesPerRowBefore} to ${x.bytesPerRowAfter}`])));
  }
  if (s.notMeasured.length) out.push("## Not measured", "", ...s.notMeasured.map((x) => `- ${x.id}: ${x.status}${x.error ? ` (${x.error})` : ""}`), "");
  return out.join("\n");
}
