import { useState, type CSSProperties } from "react";
import { cx } from "../../landing/motion";
import { formatSeconds, usesTls } from "../round";
import { Bytes } from "./Bytes";
import { DIGITS } from "./digits";
import { Frame } from "./Frame";
import { FRAME, requestLines, STATUSES, textOf, otherStatus } from "./http";
import { Choice, ErrorClass, Recorded, Trace, type Leg, type Work } from "./parts";
import { useSequence, type SceneProps } from "./scene";
import s from "./Request.module.css";

type Tab = "time" | "request" | "status";
const NEAR = "var(--ph-connect)";
const FAR = "var(--ph-dns)";
const WORK = "var(--ph-ttfb)";
const PLAY = 8000;
/** The axis of the example, in ms. */
const MAX = 600;

export function Request(props: SceneProps) {
  const [tab, setTab] = useState<Tab>("time");
  const { moving, onDone } = props;
  const seq = useSequence(1, { moving, ms: PLAY + 900, onDone });
  const [run, setRun] = useState(0);
  return (
    <Frame
      tabs={[["time", "First byte"], ["request", "The request"], ["status", "The status"]]}
      tab={tab}
      onTab={setTab}
      onReplay={tab === "time" && moving ? () => { setRun((n) => n + 1); seq.replay(); } : undefined}
    >
      {tab === "time" && <FirstByte key={run} {...props} playing={seq.auto} stop={() => seq.pick(1)} />}
      {tab === "request" && <Sent {...props} />}
      {tab === "status" && <StatusLine key={props.lane?.region} {...props} />}
    </Frame>
  );
}

/* ---------- where the time to the first byte goes ---------- */

function FirstByte({ subject, lane, broken, playing, stop }: SceneProps & { playing: boolean; stop(): void }) {
  const [edge, setEdge] = useState(true);
  const [near, setNear] = useState(20);
  const [far, setFar] = useState(160);
  const [work, setWork] = useState(140);
  const silent = broken === "slow-answer";
  const failed = broken === "status-500";
  const limit = subject.monitor.timeoutMs;
  const set = (f: (n: number) => void) => (n: number) => { stop(); f(n); };

  const trip = near + far;
  const first = trip + work;
  const end = silent ? limit : first;
  const max = silent ? limit * 1.02 : MAX;
  const back = failed ? "var(--alert)" : null;
  const legs: Leg[] = [];
  const works: Work[] = [];
  const last = edge ? 2 : 1;
  if (edge) {
    legs.push({ from: 0, to: 1, t0: 0, t1: near / 2, color: NEAR }, { from: 1, to: 2, t0: near / 2, t1: trip / 2, color: FAR });
  } else legs.push({ from: 0, to: 1, t0: 0, t1: trip / 2, color: FAR });
  works.push({ rail: last, t0: trip / 2, t1: silent ? limit : trip / 2 + work, color: WORK });
  if (!silent) {
    const t = trip / 2 + work;
    if (edge) legs.push({ from: 2, to: 1, t0: t, t1: t + far / 2, color: back ?? FAR }, { from: 1, to: 0, t0: t + far / 2, t1: first, color: back ?? NEAR });
    else legs.push({ from: 1, to: 0, t0: t, t1: first, color: back ?? FAR });
  }
  const rails = edge ? [{ name: "Probe" }, { name: "Network", sub: "in front" }, { name: "Site's server" }] : [{ name: "Probe" }, { name: "Site's server" }];
  const measured = broken ? null : (lane?.result?.ttfbMs ?? null);
  const width = (ms: number) => `${Math.min(100, (ms / max) * 100)}%`;
  const parts = edge
    ? ([["near", near / 2], ["far", far / 2], ["work", work], ["far", far / 2], ["near", near / 2]] as const)
    : ([["far", trip / 2], ["work", work], ["far", trip / 2]] as const);

  return (
    <div>
      <Trace
        rails={rails}
        gap={edge ? 66 : 132}
        max={max}
        legs={legs}
        works={works}
        playMs={playing ? PLAY : null}
        until={end}
        {...(silent ? { limit: { t: limit, label: `Limit, ${formatSeconds(limit)}` } } : {})}
        label={silent ? "The request arrives, and nothing comes back before the time limit" : `The request travels for ${trip / 2} ms, the server works for ${work} ms, and the first byte travels back for ${trip / 2} ms`}
      />
      <div className={s.sums}>
        <span>{silent ? "Waited" : "Example"}</span>
        <div className={s.sum}>
          {silent ? <i style={{ width: width(limit), "--c": "var(--alert)" } as CSSProperties} /> : parts.map(([k, ms], i) => <i key={i} data-k={k} style={{ width: width(ms) }} />)}
          {!silent && <b>{first} ms</b>}
        </div>
        {measured !== null && (
          <>
            <span>This round</span>
            <div className={s.sum}>
              <i data-k="measured" data-more={measured > max || undefined} style={{ width: measured > max ? "78%" : width(measured) }} />
              <b>{measured.toLocaleString("en-US")} ms measured</b>
            </div>
          </>
        )}
      </div>
      {silent ? (
        <div className={s.told}>
          <Recorded id="slow-answer">
            The connection is open and the request has been sent, but no byte comes back. At the monitor's limit the probe closes the connection. The limit counts from the start of the check.
          </Recorded>
          <p className={s.quiet}>The trips are in the drawing too. At this scale, one is thinner than a cell.</p>
        </div>
      ) : (
        <>
          <div className={s.knobs}>
            <Knob k="near" name="Trip to the network" unit="ms" min={2} max={60} step={2} value={near} onChange={set(setNear)} off={!edge} />
            <Knob k="far" name={edge ? "On to the server" : "Trip to the server"} unit="ms" min={0} max={240} step={10} value={edge ? far : trip} onChange={set((n) => setFar(edge ? n : Math.max(0, n - near)))} />
            <Knob k="work" name="Server work" unit="ms" min={0} max={260} step={10} value={work} onChange={set(setWork)} />
          </div>
          <div className={s.told}>
            {failed ? (
              <Recorded id="status-500">
                Every step works and takes its normal time. The first bytes carry status 500, and that fails the check. The probe still reads up to 1 MiB, and keeps the first 512 bytes as the error detail.
              </Recorded>
            ) : (
              <p>
                <b>One trip is the floor.</b> With no server work at all, this first byte would still take {trip} ms. {measured !== null && "The round records only the sum, so its bar has no parts."}
              </p>
            )}
            <Choice label="What stands in front of the site" options={[["edge", "Network in front"], ["direct", "Direct"]]} value={edge ? "edge" : "direct"} onPick={(v) => { stop(); setEdge(v === "edge"); }} />
          </div>
          {!failed && <p className={s.quiet}>Example times. A network such as Cloudflare can also answer from a stored copy, without the second leg. That is left out.</p>}
        </>
      )}
    </div>
  );
}

function Knob({ k, name, unit, min, max, step, value, onChange, off = false }: { k: string; name: string; unit: string; min: number; max: number; step: number; value: number; onChange(n: number): void; off?: boolean }) {
  return (
    <label className={s.knob} data-off={off || undefined}>
      <span><i data-k={k} />{name}<b>{off ? "none" : `${value} ${unit}`}</b></span>
      <input type="range" min={min} max={max} step={step} value={value} disabled={off} onChange={(e) => onChange(Number(e.target.value))} aria-valuetext={`${value} ${unit}`} />
    </label>
  );
}

/* ---------- the request itself, in both forms ---------- */

function pathOf(target: string | null): string {
  try {
    const u = new URL(target ?? "");
    return u.pathname + u.search;
  } catch {
    return "/";
  }
}

function Sent({ subject, lane, host }: SceneProps) {
  const https = usesTls(subject.monitor);
  const [form, setForm] = useState<"h2" | "h1">(https ? "h2" : "h1");
  const [sel, setSel] = useState(0);
  const lines = requestLines(form, { host: host.includes(":") ? `[${host}]` : host, path: pathOf(subject.monitor.target), https, region: lane?.region ?? "fra", origin: location.origin });
  const line = lines[Math.min(sel, lines.length - 1)]!;
  const size = new TextEncoder().encode(lines.map((l) => `${textOf(l)}\r\n`).join("") + "\r\n").length;
  return (
    <div className={s.sent}>
      <div>
        <div className={s.form}>
          <Choice label="Version of HTTP" options={[["h2", "HTTP/2"], ["h1", "HTTP/1.1"]]} value={form} onPick={(v) => { setForm(v); setSel(0); }} />
        </div>
        <div className={s.lines} role="group" aria-label="The request, line by line">
          {lines.map((l, i) => (
            <button key={l.name} type="button" aria-pressed={line === l} onClick={() => setSel(i)}>
              <b>{l.name}{form === "h1" && l.name !== "GET" && ":"}</b> {l.value}
            </button>
          ))}
        </div>
        <p className={s.says}>{line.says}</p>
      </div>
      <div>
        {form === "h2" ? (
          <>
            <Bytes title="HTTP/2 frame header, 9 bytes" fields={FRAME} first={2} label="Fields of the frame header" />
            <p className={s.quiet}>The list follows in compressed form (HPACK): common names become one-byte numbers. Left out: the settings both sides send first.</p>
          </>
        ) : (
          <>
            <p className={s.textHead}><span>Plain text, {size} bytes in all</span><small>one cell is a byte</small></p>
            <Letters text={textOf(line)} />
            <p className={s.quiet}>Each line ends with two invisible bytes, CR and LF. An empty line ends the request.</p>
          </>
        )}
        <p className={s.pick}>{https ? "The server picks the version in the TLS step. The round doesn't record which one it was." : "Without TLS, the probe always uses HTTP/1.1."}</p>
      </div>
    </div>
  );
}

const SHOWN = 78;
function Letters({ text }: { text: string }) {
  const cut = text.length > SHOWN;
  return (
    <div className={s.letters} role="img" aria-label={text}>
      {[...(cut ? text.slice(0, SHOWN) : text)].map((c, i) => <i key={i} data-space={c === " " || undefined}>{c}</i>)}
      {cut ? <i data-end="">…</i> : <><i data-end="">CR</i><i data-end="">LF</i></>}
    </div>
  );
}

/* ---------- the status ---------- */

function StatusLine({ lane, broken, subject }: SceneProps) {
  const own = broken === "status-500" ? 500 : (lane?.result?.statusCode ?? 200);
  const [code, setCode] = useState(own);
  const list = STATUSES.some((x) => x.code === own) ? STATUSES : [...STATUSES, otherStatus(own)].sort((a, b) => a.code - b.code);
  const st = list.find((x) => x.code === code)!;
  const digits = String(code);
  return (
    <div className={s.status}>
      <div className={s.codes} role="group" aria-label="Status code">
        {list.map((x) => (
          <button key={x.code} type="button" aria-pressed={x.code === code} onClick={() => setCode(x.code)}>{x.code}</button>
        ))}
      </div>
      <div className={s.arrives}>
        <div className={cx(s.big, !st.passes && s.fails)} role="img" aria-label={`Status ${code}`}>
          {[...digits].map((d, n) => (
            <span key={n} data-first={n === 0 || undefined}>
              {DIGITS[d]!.flatMap((row, y) => [...row].map((on, x) => <i key={`${y}${x}`} data-on={on === "1" || undefined} />))}
            </span>
          ))}
        </div>
        <div className={s.meaning}>
          <h3>{code}{st.text && ` ${st.text}`}</h3>
          <p>{st.says}</p>
          {st.passes ? <p className={s.pass}><i aria-hidden="true" />Passes, unless the monitor expects another status.</p> : <ErrorClass name={st.errorClass!}>{broken === "status-500" && code === 500 ? "Recorded in this example." : "Fails, unless the monitor expects this status."}</ErrorClass>}
        </div>
      </div>
      <div className={s.order} role="img" aria-label="The status arrives first, then the headers, then the body">
        <i data-p="status" /><i data-p="headers" /><i data-p="body" />
      </div>
      <div className={s.orderText}><span>Status</span><span>Headers</span><span>Body, the page itself</span></div>
      <p className={s.says}>
        The status stands at the very start of the answer. Its first digit gives the kind: 2 is success, 3 is another address, 4 is a problem with the request, 5 is a problem at the server.
        {subject.monitor.followRedirects && code === 301 ? " This monitor follows redirects." : ""}
      </p>
    </div>
  );
}
