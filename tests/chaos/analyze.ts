// Turns one run's recorded data into numbers. Pure: no clock, no Docker, no database.
// What each number means is written next to it in METRICS.
import type { Analysis, Check, Metrics, Monitor, Raw, Result, Round, TimelineEvent, Times } from "./types.ts";

/** PRODUCT_SPEC 10.3: schedule drift stays under the 20 s batch window plus 1 s. */
export const LATE_MS = 21_000;
/** A lag above this counts as a backlog; the scheduler's watermarks alone keep it between 0 and about 1 s. */
export const BACKLOG_S = 2;

export type MetricDef = { key: string; label: string; unit: "" | "s"; /** Which end is bad. */ worst: "max" | "min" };
const m = (key: string, label: string, unit: "" | "s" = "", worst: "max" | "min" = "max"): MetricDef => ({ key, label, unit, worst });

export const METRICS: MetricDef[] = [
  // Rounds: slots of the scheduler's own grid from readyAt to windowEnd.
  m("slots", "Rounds expected", "", "min"),
  m("missed", "Rounds missed (no row in rounds)"),
  m("notClosed", "Rounds never closed"),
  m("late", "Rounds dispatched more than 21 s late"),
  m("driftMedianS", "Dispatch delay, median", "s"),
  m("driftP99S", "Dispatch delay, p99", "s"),
  m("driftMaxS", "Dispatch delay, longest", "s"),
  m("unknown", "Rounds closed UNKNOWN"),
  m("under3", "Rounds with fewer than 3 regions reporting"),
  m("verdictP99S", "Last result received to round closed, p99", "s"),
  m("duplicateChecks", "Checks sent again to a target (same host, region and slot)"),
  m("missingChecks", "Region slots whose check never reached the target"),
  m("longestCheckGapS", "Longest time without any check at the targets", "s"),
  m("doubleVotes", "Rounds that counted more votes than they have results"),
  // Incidents.
  m("missingIncidents", "Broken monitors without an incident"),
  m("extraIncidents", "Incidents beyond one per outage"),
  m("earlyIncidents", "Incidents opened with fewer than 2 DOWN rounds"),
  m("falseIncidents", "Incidents on healthy monitors"),
  m("openAtEnd", "Incidents still open at the end"),
  m("detectMedianS", "Outage start to incident, median", "s"),
  m("detectMaxS", "Outage start to incident, longest", "s"),
  m("detect30MaxS", "The same for 30 s monitors, longest", "s"),
  m("detect60MaxS", "The same for 60 s monitors, longest", "s"),
  m("detectOverLimit", "Incidents later than interval x 2 + 30 s"),
  m("confirmMedianS", "First failure (its slot) to incident, median", "s"),
  m("confirmMaxS", "First failure (its slot) to incident, longest", "s"),
  m("resolveMedianS", "Outage end to resolved, median", "s"),
  m("resolveMaxS", "Outage end to resolved, longest", "s"),
  // Alerts: what the receiver answered with 200, or would have when the notifier died waiting.
  m("alertsExpected", "Alerts expected (1 DOWN per incident, 1 RECOVERED per resolved one)", "", "min"),
  m("alertsLost", "Alerts lost"),
  m("alertsRepeated", "Alerts received again with the same key"),
  m("alertsTwoKeys", "Alerts received under a second key"),
  m("alertsOutOfOrder", "Incidents whose RECOVERED came before a DOWN"),
  m("alertsFalse", "Alerts for healthy monitors"),
  m("alertMedianS", "Alert queued to received, median", "s"),
  m("alertP95S", "Alert queued to received, p95", "s"),
  m("alertMaxS", "Alert queued to received, longest", "s"),
  m("outboxOpen", "Outbox rows neither delivered nor failed at the end"),
  m("outboxFailed", "Outbox rows given up (FAILED)"),
  // Recovery: seconds after the fault, and after its removal. Null where it did not happen or doesn't apply.
  m("schedulerLeaderS", "Fault to another scheduler holding the lock", "s"),
  m("evaluatorLeaderS", "Fault to another evaluator holding the lock", "s"),
  m("schedulerLeaderAfterS", "Fault removed to another scheduler holding the lock", "s"),
  m("evaluatorLeaderAfterS", "Fault removed to another evaluator holding the lock", "s"),
  m("firstCheckS", "Fault to the next check at a target", "s"),
  m("firstCheckAfterS", "Fault removed to the next check at a target", "s"),
  m("firstRoundS", "Fault to the next closed round", "s"),
  m("firstRoundAfterS", "Fault removed to the next closed round", "s"),
  m("backlogMaxS", "Oldest unprocessed result after the fault, longest", "s"),
  m("backlogNormalS", "Fault to the backlog gone for good", "s"),
  m("backlogNormalAfterS", "Fault removed to the backlog gone for good", "s"),
];

/** FNV-1a 64 of the id, mod the interval: services/scheduler monitor.go Jitter. */
export function jitterMs(id: string, intervalS: number): number {
  let h = 0xcbf29ce484222325n;
  for (const b of new TextEncoder().encode(id)) h = ((h ^ BigInt(b)) * 0x100000001b3n) & 0xffffffffffffffffn;
  return Number(h % BigInt(intervalS * 1000));
}

/** The latest slot at or before t: services/scheduler monitor.go SlotAtOrBefore. */
export const slotAt = (mon: Pick<Monitor, "intervalS" | "jitterMs">, t: number): number => {
  const iv = mon.intervalS * 1000;
  return Math.floor((t - mon.jitterMs) / iv) * iv + mon.jitterMs;
};

/** Every slot in [from, to]. */
export function slotsBetween(mon: Pick<Monitor, "intervalS" | "jitterMs">, from: number, to: number): number[] {
  const iv = mon.intervalS * 1000;
  const out: number[] = [];
  let s = slotAt(mon, from);
  if (s < from) s += iv;
  for (; s <= to; s += iv) out.push(s);
  return out;
}

/** Nearest-rank percentile, p in 0..100. */
export function percentile(xs: number[], p: number): number | null {
  if (!xs.length) return null;
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)]!;
}
export function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}
const max = (xs: number[]): number | null => (xs.length ? xs.reduce((a, b) => Math.max(a, b)) : null);
const sec = (ms: number | null): number | null => (ms === null ? null : Math.round(ms) / 1000);
const key = (...parts: (string | number)[]) => parts.join("|");

export type SlottedCheck = Check & { monitorId: string; slot: number; matched: boolean };

/**
 * The slot each check at the fleet belongs to. A request carries no slot, so:
 * 1. the stored result of the same monitor and region whose check started just before the request names it;
 * 2. any other request was sent a second time, or its result was lost. The scheduler only ever sends a
 *    monitor's latest slot, so that is the latest one before the request, except when that slot was
 *    dispatched later still and the one before has no request of its own: then a frozen probe held it back.
 */
export function assignSlots(checks: Check[], results: Result[], rounds: Round[], monitors: Monitor[]): SlottedCheck[] {
  const byHost = new Map(monitors.map((x) => [x.host, x]));
  const dispatched = new Map(rounds.map((r) => [key(r.monitorId, r.slot), r.dispatchedAt]));
  const pools = new Map<string, Result[]>();
  for (const r of results) {
    if (r.source !== "PROBE") continue;
    const k = key(r.monitorId, r.region);
    if (!pools.has(k)) pools.set(k, []);
    pools.get(k)!.push(r);
  }
  const out: SlottedCheck[] = [];
  const own = new Set<string>();
  // A result takes the first request that follows its start.
  const taken = new Set<Result>();
  const rest: { c: Check; mon: Monitor }[] = [];
  for (const c of [...checks].sort((a, b) => a.at - b.at)) {
    const mon = byHost.get(c.host);
    if (!mon) continue;
    const hit = (pools.get(key(mon.id, c.region)) ?? [])
      .filter((r) => !taken.has(r) && r.startedAt <= c.at + 20 && c.at - r.startedAt <= 2_000)
      .sort((a, b) => b.startedAt - a.startedAt)[0];
    if (!hit) {
      rest.push({ c, mon });
      continue;
    }
    taken.add(hit);
    own.add(key(mon.id, c.region, hit.slot));
    out.push({ ...c, monitorId: mon.id, slot: hit.slot, matched: true });
  }
  for (const { c, mon } of rest) {
    let slot = slotAt(mon, c.at);
    const sent = dispatched.get(key(mon.id, slot));
    const before = slot - mon.intervalS * 1000;
    if (sent != null && sent > c.at + 5 && !own.has(key(mon.id, c.region, before))) slot = before;
    out.push({ ...c, monitorId: mon.id, slot, matched: false });
  }
  return out.sort((a, b) => a.at - b.at);
}

function roundMetrics(raw: Raw, checks: SlottedCheck[], from: number, to: number) {
  const byId = new Map(raw.monitors.map((x) => [x.id, x]));
  const expected = raw.monitors.flatMap((mon) => slotsBetween(mon, from, to).map((slot) => ({ mon, slot })));
  const wanted = new Set(expected.map((e) => key(e.mon.id, e.slot)));
  const rounds = new Map(raw.rounds.map((r) => [key(r.monitorId, r.slot), r]));
  const present = expected.flatMap((e) => rounds.get(key(e.mon.id, e.slot)) ?? []);
  const name = (monitorId: string, slot: number) => ({ host: byId.get(monitorId)?.host, slot: new Date(slot).toISOString() });
  const missed = expected.filter((e) => !rounds.has(key(e.mon.id, e.slot)));
  const drift = present.filter((r) => r.dispatchedAt !== null).map((r) => r.dispatchedAt! - r.slot);
  const late = present.filter((r) => r.dispatchedAt !== null && r.dispatchedAt - r.slot > LATE_MS);

  const votes = new Map<string, { reporting: number; failures: number; lastAt: number; regions: Set<string> }>();
  for (const r of raw.results) {
    const k = key(r.monitorId, r.slot);
    const v = votes.get(k) ?? { reporting: 0, failures: 0, lastAt: 0, regions: new Set<string>() };
    votes.set(k, v);
    v.lastAt = Math.max(v.lastAt, r.receivedAt);
    if (r.source !== "PROBE" || r.late || r.unhealthy || v.regions.has(r.region)) continue;
    v.regions.add(r.region);
    v.reporting++;
    if (!r.ok) v.failures++;
  }
  const closed = present.filter((r) => r.closedAt !== null);
  const compared = closed.map((r) => ({ r, v: votes.get(key(r.monitorId, r.slot)) }));
  const doubled = compared.filter(({ r, v }) => r.reporting! > (v?.reporting ?? 0) || r.failures! > (v?.failures ?? 0));
  const undercounted = compared.filter(({ r, v }) => r.reporting! < (v?.reporting ?? 0));

  const sent = new Map<string, SlottedCheck[]>();
  for (const c of checks) {
    const k = key(c.monitorId, c.slot);
    if (!wanted.has(k)) continue;
    const kr = key(k, c.region);
    if (!sent.has(kr)) sent.set(kr, []);
    sent.get(kr)!.push(c);
  }
  const repeats = [...sent.values()].filter((cs) => cs.length > 1);
  const regions = [...new Set(raw.results.map((r) => r.region).filter((r) => r !== "hb"))].sort();
  const unreached = expected.flatMap((e) => regions.filter((r) => !sent.has(key(e.mon.id, e.slot, r))).map((region) => ({ ...e, region })));
  const arrivals = raw.checks.map((c) => c.at).filter((t) => t >= from && t <= to).sort((a, b) => a - b);
  const gaps = arrivals.slice(1).map((t, i) => t - arrivals[i]!);

  return {
    metrics: {
      slots: expected.length,
      missed: missed.length,
      notClosed: present.length - closed.length,
      late: late.length,
      driftMedianS: sec(median(drift)), driftP99S: sec(percentile(drift, 99)), driftMaxS: sec(max(drift)),
      unknown: closed.filter((r) => r.verdict === "UNKNOWN").length,
      under3: closed.filter((r) => r.reporting! < 3).length,
      verdictP99S: sec(percentile(compared.filter(({ v }) => v).map(({ r, v }) => r.closedAt! - v!.lastAt), 99)),
      duplicateChecks: repeats.reduce((n, cs) => n + cs.length - 1, 0),
      missingChecks: unreached.length,
      longestCheckGapS: sec(max(gaps)),
      doubleVotes: doubled.length,
    },
    details: {
      missedSlots: missed.map((e) => name(e.mon.id, e.slot)),
      lateRounds: late.map((r) => ({ ...name(r.monitorId, r.slot), driftS: sec(r.dispatchedAt! - r.slot) })),
      unknownRounds: closed.filter((r) => r.verdict === "UNKNOWN").map((r) => name(r.monitorId, r.slot)),
      repeatedChecks: repeats.map((cs) => ({ ...name(cs[0]!.monitorId, cs[0]!.slot), region: cs[0]!.region, at: cs.map((c) => new Date(c.at).toISOString()) })),
      doubledRounds: doubled.map(({ r }) => name(r.monitorId, r.slot)),
      // Should all be 0: they would point at the harness or at votes the evaluator ignored.
      sanity: {
        votesNotCounted: undercounted.length,
        roundsOffTheGrid: raw.rounds.filter((r) => r.slot >= from && r.slot <= to && !wanted.has(key(r.monitorId, r.slot))).length,
        resultsWithoutCheck: raw.results.filter((r) => r.source === "PROBE" && wanted.has(key(r.monitorId, r.slot)) && !sent.has(key(r.monitorId, r.slot, r.region))).length,
        checksOfOtherHosts: raw.checks.filter((c) => !raw.monitors.some((x) => x.host === c.host)).length,
        downRoundsOnHealthy: closed.filter((r) => r.verdict === "DOWN" && !byId.get(r.monitorId)!.broken).length,
      },
    },
  };
}

function incidentMetrics(raw: Raw, outageStart: number, outageEnd: number | null) {
  const of = (id: string) => raw.incidents.filter((i) => i.monitorId === id).sort((a, b) => a.openedAt - b.openedAt);
  const broken = raw.monitors.filter((x) => x.broken).map((mon) => ({ mon, incidents: of(mon.id) }));
  const first = broken.flatMap(({ mon, incidents }) => (incidents[0] ? [{ mon, i: incidents[0] }] : []));
  const detect = (s?: number) => first.filter(({ mon }) => !s || mon.intervalS === s).map(({ i }) => i.openedAt - outageStart);
  const confirm = first.map(({ i }) => i.openedAt - i.firstFailureAt);
  const resolve = outageEnd === null ? [] : first.flatMap(({ i }) => (i.resolvedAt === null ? [] : [i.resolvedAt - outageEnd]));
  const downRounds = (id: string, i: { firstFailureAt: number; openedAt: number }) =>
    raw.rounds.filter((r) => r.monitorId === id && r.verdict === "DOWN" && r.slot >= i.firstFailureAt && r.closedAt! <= i.openedAt).length;
  const healthy = new Set(raw.monitors.filter((x) => !x.broken).map((x) => x.id));
  return {
    metrics: {
      missingIncidents: broken.filter((b) => !b.incidents.length).length,
      extraIncidents: broken.reduce((n, b) => n + Math.max(0, b.incidents.length - 1), 0),
      earlyIncidents: first.filter(({ mon, i }) => downRounds(mon.id, i) < 2).length,
      falseIncidents: raw.incidents.filter((i) => healthy.has(i.monitorId)).length,
      openAtEnd: raw.incidents.filter((i) => i.resolvedAt === null).length,
      detectMedianS: sec(median(detect())), detectMaxS: sec(max(detect())),
      detect30MaxS: sec(max(detect(30))), detect60MaxS: sec(max(detect(60))),
      detectOverLimit: first.filter(({ mon, i }) => i.openedAt - outageStart > (mon.intervalS * 2 + 30) * 1000).length,
      confirmMedianS: sec(median(confirm)), confirmMaxS: sec(max(confirm)),
      resolveMedianS: sec(median(resolve)), resolveMaxS: sec(max(resolve)),
    },
    details: {
      monitors: broken.map(({ mon, incidents }) => ({
        host: mon.host, intervalS: mon.intervalS, incidents: incidents.length,
        detectS: incidents[0] ? sec(incidents[0].openedAt - outageStart) : null,
        confirmS: incidents[0] ? sec(incidents[0].openedAt - incidents[0].firstFailureAt) : null,
        resolveS: incidents[0]?.resolvedAt && outageEnd ? sec(incidents[0].resolvedAt - outageEnd) : null,
      })),
    },
  };
}

function alertMetrics(raw: Raw) {
  const byId = new Map(raw.monitors.map((x) => [x.id, x]));
  const accepted = raw.hooks.filter((h) => h.status === 200).sort((a, b) => a.at - b.at);
  const count = new Map<string, number>();
  for (const h of accepted) count.set(h.key, (count.get(h.key) ?? 0) + 1);
  const lost: unknown[] = [];
  const outOfOrder: unknown[] = [];
  let expected = 0;
  let twoKeys = 0;
  for (const i of raw.incidents) {
    const mon = byId.get(i.monitorId);
    if (!mon) continue;
    const got = (event: string) => accepted.filter((h) => h.event === event && h.key.startsWith(`inc:${i.id}:${event}:`));
    const events = i.resolvedAt === null ? ["DOWN"] : ["DOWN", "RECOVERED"];
    for (const event of events) {
      expected++;
      const keys = new Set(got(event).map((h) => h.key));
      twoKeys += Math.max(0, keys.size - 1);
      if (!keys.size) {
        const row = raw.outbox.find((o) => o.incidentId === i.id && o.event === event);
        lost.push({ host: mon.host, event, outbox: row?.status ?? "no row", attempts: row?.attempts, error: row?.lastError });
      }
    }
    const recovered = got("RECOVERED")[0];
    if (recovered && got("DOWN").some((d) => d.at > recovered.at)) outOfOrder.push({ host: mon.host });
  }
  const healthyPaths = new Set(raw.monitors.filter((x) => !x.broken).map((x) => x.path));
  const delay = raw.outbox.flatMap((o) => {
    const h = accepted.find((x) => x.key === o.key);
    return h ? [h.at - o.createdAt] : [];
  });
  return {
    metrics: {
      alertsExpected: expected,
      alertsLost: lost.length,
      alertsRepeated: [...count.values()].reduce((n, c) => n + c - 1, 0),
      alertsTwoKeys: twoKeys,
      alertsOutOfOrder: outOfOrder.length,
      alertsFalse: accepted.filter((h) => healthyPaths.has(h.path)).length,
      alertMedianS: sec(median(delay)), alertP95S: sec(percentile(delay, 95)), alertMaxS: sec(max(delay)),
      outboxOpen: raw.outbox.filter((o) => o.status !== "DELIVERED" && o.status !== "FAILED").length,
      outboxFailed: raw.outbox.filter((o) => o.status === "FAILED").length,
    },
    details: {
      lostAlerts: lost, outOfOrder,
      repeatedAlerts: [...count].filter(([, c]) => c > 1).map(([k]) => ({
        key: k, at: accepted.filter((h) => h.key === k).map((h) => new Date(h.at).toISOString()),
      })),
      refusedRequests: raw.hooks.length - accepted.length,
      // Marked delivered without a send ("already recovered" and the like).
      skippedRows: raw.outbox.filter((o) => o.lastError?.startsWith("skipped:")).length,
    },
  };
}

function recoveryMetrics(raw: Raw, faultAt: number | null, removedAt: number | null, to: number): Metrics {
  if (faultAt === null) return {};
  const after = (t: number | null, from: number | null) => (t === null || from === null || t < from ? null : sec(t - from));
  const next = (times: number[], from: number | null) => (from === null ? null : (times.filter((t) => t >= from).sort((a, b) => a - b)[0] ?? null));
  /** The first holder after the fault that isn't the one that held the lock when it struck. */
  const leader = (kind: "scheduler" | "evaluator") => {
    const seen = raw.locks.filter((l) => l.kind === kind).sort((a, b) => a.at - b.at);
    const old = seen.filter((l) => l.at <= faultAt && l.holder !== "?").at(-1)?.holder ?? null;
    return seen.find((l) => l.at > faultAt && l.holder !== null && l.holder !== "?" && l.holder !== old)?.at ?? null;
  };
  const checks = raw.checks.map((c) => c.at);
  const closings = raw.rounds.flatMap((r) => (r.closedAt === null ? [] : [r.closedAt]));
  const samples = raw.backlog.filter((b) => b.at >= faultAt && b.at <= to && b.lagS !== null).sort((a, b) => a.at - b.at);
  const lastBehind = samples.filter((b) => b.lagS! > BACKLOG_S).at(-1);
  const normal = lastBehind ? (samples.find((b) => b.at > lastBehind.at)?.at ?? null) : null;
  const [s, e] = [leader("scheduler"), leader("evaluator")];
  return {
    schedulerLeaderS: after(s, faultAt), evaluatorLeaderS: after(e, faultAt),
    schedulerLeaderAfterS: after(s, removedAt), evaluatorLeaderAfterS: after(e, removedAt),
    firstCheckS: after(next(checks, faultAt), faultAt), firstCheckAfterS: after(next(checks, removedAt), removedAt),
    firstRoundS: after(next(closings, faultAt), faultAt), firstRoundAfterS: after(next(closings, removedAt), removedAt),
    backlogMaxS: max(samples.map((b) => b.lagS!)),
    backlogNormalS: after(normal, faultAt), backlogNormalAfterS: after(normal, removedAt),
  };
}

function timeline(raw: Raw, checks: SlottedCheck[], t: Times): TimelineEvent[] {
  const host = new Map(raw.monitors.map((x) => [x.id, x.host]));
  const out: TimelineEvent[] = [];
  const add = (at: number | null, kind: string, rest: object = {}) => void (at !== null && out.push({ at, kind, ...rest }));
  add(t.readyAt, "ready");
  add(t.outageStart, "outage-start");
  add(t.outageEnd, "outage-end");
  add(t.windowEnd, "settled");
  for (const s of raw.steps) add(s.at, "step", { name: s.name, doneAt: s.doneAt, ...s.detail });
  for (const l of raw.locks) add(l.at, l.holder === null ? "lock-free" : l.holder === "?" ? "lock-unknown" : "lock-held", { service: l.kind, holder: l.holder });
  for (const c of checks) add(c.at, "check", { host: c.host, region: c.region, status: c.status, slot: c.slot });
  for (const r of raw.rounds) {
    add(r.closedAt, "round-closed", { host: host.get(r.monitorId), slot: r.slot, dispatchedAt: r.dispatchedAt, verdict: r.verdict, reporting: r.reporting });
  }
  for (const i of raw.incidents) {
    add(i.openedAt, "incident-opened", { host: host.get(i.monitorId), incident: i.id });
    add(i.resolvedAt, "incident-resolved", { host: host.get(i.monitorId), incident: i.id });
  }
  for (const o of raw.outbox) add(o.createdAt, "alert-queued", { event: o.event, key: o.key });
  const at = new Map(raw.monitors.map((x) => [x.path, x.host]));
  for (const h of raw.hooks) add(h.at, "alert-received", { host: at.get(h.path), event: h.event, key: h.key, status: h.status, abandoned: h.abandoned });
  for (const l of raw.leaderLog ?? []) add(l.at, "leader-log", { service: l.service, msg: l.msg });
  for (const e of raw.systemEvents) add(e.at, "system-event", { name: e.kind, region: e.region });
  const from = t.readyAt ?? 0;
  const zero = t.faultAt ?? t.outageStart ?? from;
  return out.filter((e) => e.at >= from - 60_000).sort((a, b) => a.at - b.at).map((e) => ({ ...e, sinceFaultS: Math.round(e.at - zero) / 1000 }));
}

/** Null when the run ended before the outage began: there is nothing to measure. */
export function analyze(raw: Raw, t: Times): Analysis | null {
  if (t.readyAt === null || t.outageStart === null) return null;
  const to = t.windowEnd ?? t.finishedAt;
  const checks = assignSlots(raw.checks, raw.results, raw.rounds, raw.monitors);
  const rounds = roundMetrics(raw, checks, t.readyAt, to);
  const incidents = incidentMetrics(raw, t.outageStart, t.outageEnd);
  const alerts = alertMetrics(raw);
  return {
    metrics: { ...rounds.metrics, ...incidents.metrics, ...alerts.metrics, ...recoveryMetrics(raw, t.faultAt, t.faultRemovedAt, to) },
    details: { ...rounds.details, ...incidents.details, ...alerts.details },
    timeline: timeline(raw, checks, t),
  };
}
