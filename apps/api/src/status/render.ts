import { ASSETS } from "./assets.js";
import type { PublicPage } from "./public.js";

type Service = PublicPage["services"][number];
type Incident = PublicPage["incidents"][number];

/** By mail, not a public issue: a report can hold private details. */
const REPORT_MAIL = "abuse@kalive.dev";

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
/** For text and for quoted attributes. Everything a user wrote goes through it. */
const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => ENTITIES[c]!);
/** A name inside our own text. bdi: its writing direction can't reorder the words around it. */
const name = (s: string): string => `<bdi>${esc(s)}</bdi>`;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "22 Dec 2026", from an ISO date or time. */
const day = (iso: string): string => `${Number(iso.slice(8, 10))} ${MONTHS[Number(iso.slice(5, 7)) - 1]} ${iso.slice(0, 4)}`;
const clock = (iso: string): string => `${iso.slice(11, 16)} UTC`;
const time = (iso: string, text = `${day(iso)}, ${clock(iso)}`, attrs = ""): string =>
  `<time${attrs} datetime="${esc(iso)}">${text}</time>`;

const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
const percent = (a: number): string => (a === 100 ? "100%" : `${a.toFixed(2)}%`);

function duration(fromIso: string, toIso: string): string {
  const min = Math.round((Date.parse(toIso) - Date.parse(fromIso)) / 60_000);
  if (min < 1) return "less than 1 min";
  const parts = [[Math.floor(min / 1440), "d"], [Math.floor(min / 60) % 24, "h"], [min % 60, "min"]] as const;
  return parts.filter(([n]) => n > 0).slice(0, 2).map(([n, u]) => `${n} ${u}`).join(" ");
}

/** "14:02 UTC" on the day of the page, else with the date. */
const since = (iso: string, now: string): string => time(iso, iso.slice(0, 10) === now.slice(0, 10) ? clock(iso) : undefined);

function headline(p: PublicPage): { cell: string; html: string } {
  const all = p.services.length;
  const of = (state: Service["state"]) => p.services.filter((s) => s.state === state);
  const [working, down, noData, paused] = [of("working"), of("unavailable"), of("no_data"), of("paused")];
  if (all === 0) return { cell: "none", html: "This page has no services yet" };
  if (down.length === 1) {
    return { cell: "bad", html: `${name(down[0]!.name)} is unavailable${down[0]!.since ? ` since ${since(down[0]!.since, p.generatedAt)}` : ""}` };
  }
  if (down.length) return { cell: "bad", html: `${down.length} of ${all} services are unavailable` };
  if (noData.length && !working.length) return { cell: "none", html: "No recent data" };
  if (noData.length === 1) return { cell: "none", html: `No recent data for ${name(noData[0]!.name)}` };
  if (noData.length) return { cell: "none", html: `No recent data for ${noData.length} of ${all} services` };
  if (paused.length === all) return { cell: "none", html: "All services are paused" };
  if (paused.length) {
    const verb = (n: number) => (n === 1 ? "is" : "are");
    return { cell: "ok", html: `${count(working.length, "service")} ${verb(working.length)} working, ${paused.length} ${verb(paused.length)} paused` };
  }
  return { cell: "ok", html: "All services are working" };
}

function state(s: Service, now: string): string {
  switch (s.state) {
    case "working": return `<i class="c ok"></i>Working`;
    case "unavailable": return `<i class="c bad"></i><span>Unavailable${s.since ? ` since ${since(s.since, now)}` : ""}</span>`;
    case "no_data": return `<i class="c none"></i><span>No recent data${s.since ? `, last result ${since(s.since, now)}` : ""}</span>`;
    case "paused": return `<i class="c none"></i>Paused`;
  }
}

const cellClass = (a: number | null): string => (a === null ? "none" : a === 100 ? "ok" : a >= 99 ? "part" : "bad");

function serviceRow(s: Service, now: string): string {
  const label = (d: Service["days"][number]) => `${day(d.date)}: ${d.availability === null ? "no data" : percent(d.availability)}`;
  const failed = s.days.filter((d) => d.availability !== null && d.availability < 100);
  const empty = s.days.filter((d) => d.availability === null).length;
  const summary = [
    `${count(s.days.length - failed.length - empty, "day")} with no failed check`,
    `${count(failed.length, "day")} with failed checks`,
    `${count(empty, "day")} with no data`,
  ].join(", ");
  return `<li class="service">
<div class="row"><h3>${name(s.name)}</h3><p class="state">${state(s, now)}</p></div>
<div class="days" role="img" aria-label="Last ${s.days.length} days: ${summary}">${
  s.days.map((d) => `<i class="c ${cellClass(d.availability)}" title="${label(d)}"></i>`).join("")}</div>
<div class="row scale"><span>${day(s.days[0]!.date).slice(0, -5)}</span><span>${
  s.availability === null ? "No data yet" : `${percent(s.availability)} available${empty ? ` over ${count(s.days.length - empty, "day")}` : ""}`
}</span><span>${day(s.days.at(-1)!.date).slice(0, -5)}</span></div>${
  failed.length ? `
<details><summary>${count(failed.length, "day")} with failed checks</summary><ul>${
    failed.reverse().map((d) => `<li>${label(d)}</li>`).join("")}</ul></details>` : ""}
</li>`;
}

function incident(i: Incident): string {
  const when = i.endedAt
    ? `${time(i.startedAt)} to ${time(i.endedAt)} (${duration(i.startedAt, i.endedAt)})`
    : `Started ${time(i.startedAt)}. Not ended yet.`;
  const updates = i.updates.map((u) => `<li>${time(u.at, undefined, ` class="muted"`)}<p dir="auto">${esc(u.message)}</p></li>`);
  return `<li class="incident"><h3>${name(i.service)}</h3><p class="muted">${when}</p>${
    updates.length ? `<ol class="updates">${updates.join("\n")}</ol>` : ""}</li>`;
}

/** `root` is the path that the pages are under, as the visitor sees it. A relative link would break on deeper addresses. */
const asset = (root: string, file: string): string => esc(`${root}/_assets/${file}`);

const document = (root: string, title: string, body: string, script = ""): string => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${title}</title>
<link rel="stylesheet" href="${asset(root, ASSETS.css)}">${script}
</head>
<body>
${body}
</body>
</html>
`;

/**
 * The mail names the page, since the mailbox gets reports about all of them.
 * email_off: Cloudflare would swap the address for a script that this page's CSP blocks.
 */
const reportLink = (title: string): string =>
  esc(`mailto:${REPORT_MAIL}?subject=${encodeURIComponent(`Status page report: ${title}`)}`);

/** The whole page. PublicPage is all it can show (D92). */
export function renderStatusPage(p: PublicPage, root = "/s"): string {
  const now = headline(p);
  const incidents = p.incidents.length
    ? `<ol>${p.incidents.map(incident).join("\n")}</ol>`
    : `<p class="muted">No incidents in the last 30 days.</p>`;
  const services = p.services.length === 0 ? "" : `
<h2 class="vh">Services</h2>
<ul class="ex">
${p.services.map((s) => serviceRow(s, p.generatedAt)).join("\n")}
</ul>
<section>
<h2>Incidents</h2>
${incidents}
</section>
<section class="how">
<h2>How to read this page</h2>
<ul class="legend">
<li><i class="c ok"></i>No failed check</li>
<li><i class="c part"></i>Some failed, 99% or more passed</li>
<li><i class="c bad"></i>Less than 99% passed</li>
<li><i class="c none"></i>No data</li>
</ul>
<p>One square is one day in UTC. Availability is the share of checks that passed; checks without a result are left out. An incident starts once a failure is confirmed, so a day can have failed checks and no incident.</p>
</section>`;
  return document(root, `${esc(p.title)} status`, `<main>
<header>
<h1>${name(p.title)}</h1>
<p class="now"><i class="c ${now.cell}"></i><span>${now.html}</span></p>
<p class="muted">Updated ${time(p.generatedAt, undefined, ` id="updated"`)}<span id="ago"></span></p>
</header>${services}
</main>
<footer><p>This page was made by a Keepalive user. <!--email_off--><a href="${reportLink(p.title)}">Report this page</a><!--/email_off--></p></footer>`,
  `\n<script src="${asset(root, ASSETS.js)}" defer></script>`);
}

const message = (title: string, text: string) => (root: string): string =>
  document(root, title, `<main><header><h1>${title}</h1><p class="muted">${text}</p></header></main>`);

export const notFoundPage = message("Page not found", "There is no status page at this address.");
export const unavailablePage = message("Status page unavailable", "This page can't be shown right now. Try again in a minute.");
