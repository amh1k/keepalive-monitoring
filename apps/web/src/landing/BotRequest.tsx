import { useRef } from "react";
import ex from "./exhibit.module.css";
import { cx, makeClock, useExhibitMotion, type ExhibitMotion } from "./motion";
import s from "./BotRequest.module.css";

const FROM = [
  { code: "fra", name: "Frankfurt", where: "AWS eu-central-1" },
  { code: "iad", name: "Virginia", where: "AWS us-east-1" },
  { code: "sin", name: "Singapore", where: "AWS ap-southeast-1" },
];
const ORDER = ["sin", "fra", "iad"];
const STILL = "sin";

/** The request lines, as [header name, value] pairs. */
const request = (code: string): [string, string][] => [
  ["", "GET /health HTTP/1.1"],
  ["Host: ", "shop.example.com"],
  ["User-Agent: ", `KeepaliveBot/2 (+${window.location.origin}/bot)`],
  ["X-Keepalive-Region: ", code],
];

/** The request KeepaliveBot sends, typed out, and the city it came from. */
export function BotRequest() {
  const ref = useRef<HTMLDivElement>(null);
  useExhibitMotion(ref, createBotMotion);
  return (
    <div className={ex.ex} ref={ref}>
      <div className={ex.head}>
        <span className={ex.title}>The request your server receives</span>
        <span className={ex.meta}>One request per city, per round</span>
      </div>
      <div className={s.term} aria-hidden="true" data-term />
      <div className={s.from} aria-hidden="true">
        <p className={s.h}>Sent from</p>
        {FROM.map((f) => (
          <div key={f.code} className={s.r} data-code={f.code}>
            <i className={ex.cell} />
            <span>{f.name}</span>
            <span>{f.where}</span>
          </div>
        ))}
      </div>
      <p className={ex.vh}>Each request carries the user agent KeepaliveBot/2 and a header naming the city that sent it.</p>
    </div>
  );
}

/** The first `upto` characters of the request, header names dimmed. */
function typed(lines: [string, string][], upto: number): Node[] {
  const out: Node[] = [];
  let left = upto;
  for (const [k, v] of lines) {
    const full = k + v;
    if (left <= 0) break;
    const take = Math.min(left, full.length);
    left -= full.length + 1;
    const key = document.createElement("span");
    key.className = s.k;
    key.textContent = full.slice(0, Math.min(take, k.length));
    out.push(key, document.createTextNode(take > k.length ? full.slice(k.length, take) : ""));
    if (take === full.length && left > 0) out.push(document.createTextNode("\n"));
  }
  return out;
}

function createBotMotion(root: HTMLElement): ExhibitMotion {
  const term = root.querySelector<HTMLElement>("[data-term]")!;
  const rows = Array.from(root.querySelectorAll<HTMLElement>("[data-code]"));
  const clock = makeClock();
  let ci = 0;

  function setRegion(code: string, show: boolean) {
    rows.forEach((r) => (r.className = cx(s.r, show && s.show, show && r.dataset.code === code && s.on)));
  }

  function run() {
    const code = ORDER[ci++ % ORDER.length];
    const lines = request(code);
    const total = lines.reduce((a, [k, v]) => a + k.length + v.length + 1, 0);
    setRegion(code, false);
    let i = 0;
    const type = () => {
      i += 2;
      const caret = document.createElement("span");
      caret.className = s.caret;
      term.replaceChildren(...typed(lines, i), caret);
      if (i < total) clock.after(24, type);
      else {
        clock.after(300, () => setRegion(code, true));
        clock.after(3800, run);
      }
    };
    type();
  }

  return {
    start() {
      clock.clear();
      run();
    },
    stop() {
      clock.clear();
    },
    still() {
      clock.clear();
      term.replaceChildren(...typed(request(STILL), 999));
      setRegion(STILL, true);
    },
  };
}
