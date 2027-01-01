import { useRef, useState, type CSSProperties, type ReactNode } from "react";
import { cx } from "../../landing/motion";
import { breakOf } from "../breaks";
import { isAddress, segOf, usesTls } from "../round";
import { Bytes } from "./Bytes";
import { Exchange, type Message } from "./Exchange";
import { Frame } from "./Frame";
import { greatCircle, ipFields, maxReach, minTrip, PROBE_IP, SIZE, synTimes, tcpFields, TLS_FIELDS, TLS_RECORD, totalSize } from "./packets";
import { useSequence, type SceneProps } from "./scene";
import sh from "./scene.module.css";
import s from "./Tcp.module.css";

type View = "handshake" | "packet" | "way";
const PROBE = "var(--ph-connect)";
const SERVER = "var(--ph-ttfb)";
const fmt = (n: number) => n.toLocaleString("en-US");

/** The port of the target, as far as it is known. */
function portOf(target: string | null, tls: boolean): number {
  try {
    const p = new URL(target?.includes("://") ? target : `tcp://${target ?? ""}`).port;
    if (p) return Number(p);
  } catch {
    // No target, or one without a port.
  }
  return tls ? 443 : 80;
}

export function Tcp(p: SceneProps) {
  const [view, setView] = useState<View>("handshake");
  const [run, setRun] = useState(0);
  const told = useRef(false);
  const done = () => {
    if (told.current) return;
    told.current = true;
    p.onDone();
  };
  const tls = usesTls(p.subject.monitor);
  const port = portOf(p.subject.monitor.target, tls);
  return (
    <Frame<View>
      tabs={[["handshake", "The handshake"], ["packet", "The packet"], ["way", "The way"]]}
      tab={view}
      onTab={setView}
      onReplay={() => setRun((n) => n + 1)}
    >
      {view === "handshake" ? (
        <Handshake key={run} {...p} onDone={done} port={port} />
      ) : view === "packet" ? (
        <Packet key={run} {...p} onDone={() => {}} port={port} tls={tls} />
      ) : (
        <Way key={run} {...p} onDone={() => {}} />
      )}
    </Frame>
  );
}

/* ---------- 1. the handshake: RFC 9293 sections 3.4, 3.5 and, for the reset, 3.10.7.1 ---------- */

type Step = Message & { flags: string; seq: number | null; ack: number | null; says: ReactNode };
const A = 1000;
const B = 5000;
const DATA = 500;

function stepsOf({ broken, subject, port }: Pick<SceneProps, "broken" | "subject"> & { port: number }, linear: boolean): Step[] {
  const errorClass = breakOf(broken)?.errorClass;
  const syn: Step = {
    from: "probe",
    to: "server",
    label: "SYN",
    color: PROBE,
    flags: "SYN",
    seq: A,
    ack: null,
    says: `SYN asks to open a connection to port ${port}. It carries the number from which the probe counts its bytes. Real ones are random and large, here it is ${fmt(A)}. The SYN itself counts as one.`,
  };
  if (broken === "closed-port") {
    return [
      syn,
      {
        from: "server",
        to: "probe",
        label: "RST, ACK",
        bad: true,
        flags: "RST ACK",
        seq: 0,
        ack: A + 1,
        says: <>No program listens on port {port}, so the server's system answers with RST, reset. The probe knows after one trip for each address the name has, and records <code>{errorClass}</code>.</>,
      },
    ];
  }
  if (broken === "silent-port") {
    const limit = subject.monitor.timeoutMs / 1000;
    return synTimes(limit, linear).slice(0, 7).map((t, i) => ({
      ...syn,
      label: i === 0 ? "SYN" : "SYN again",
      lost: true,
      mark: `at ${t} s`,
      says:
        i === 0 ? (
          "The SYN goes out and is dropped on the way, for example by a firewall. Nothing comes back, and nothing tells the probe that it was dropped."
        ) : (
          <>The same SYN with the same number. Linux sends it again because no answer came. At {limit} s the check's own time limit ends the wait, and the probe records <code>{errorClass}</code>.</>
        ),
    }));
  }
  const open: Step[] = [
    syn,
    {
      from: "server",
      to: "probe",
      label: "SYN, ACK",
      color: SERVER,
      flags: "SYN ACK",
      seq: B,
      ack: A + 1,
      says: `The server confirms with ${fmt(A + 1)}: the next number it expects. It sends its own start, ${fmt(B)}. When this packet arrives, the connection is open for the probe and the clock stops. That is one trip.`,
    },
    {
      from: "probe",
      to: "server",
      label: "ACK",
      color: PROBE,
      flags: "ACK",
      seq: A + 1,
      ack: B + 1,
      says: `The probe confirms the server's start with ${fmt(B + 1)}. It doesn't wait for an answer to this packet, so it adds no trip to the measured time.`,
    },
  ];
  if (subject.monitor.type === "TCP") return open;
  return [
    ...open,
    {
      from: "probe",
      to: "server",
      label: `${DATA} bytes of data`,
      color: PROBE,
      flags: "PSH ACK",
      seq: A + 1,
      ack: B + 1,
      says: `The first data follows directly. Its first byte has the number ${fmt(A + 1)}. With ${DATA} bytes, the server will confirm with ${fmt(A + 1 + DATA)}. A gap in the numbers shows that a packet is missing.`,
    },
  ];
}

function Handshake(p: SceneProps & { port: number }) {
  const { moving, onDone, broken, subject } = p;
  const [linear, setLinear] = useState(false);
  const steps = stepsOf(p, linear);
  const silent = broken === "silent-port";
  const seq = useSequence(steps.length, { moving, ms: silent ? 2000 : broken ? 4000 : 2400, onDone });
  const at = seq.auto ? seq.at : steps.length;
  const [picked, setPicked] = useState<number | null>(null);
  const shown = Math.min(picked ?? at, steps.length - 1);
  const m = steps[shown]!;
  const own = m.from === "probe" ? PROBE : SERVER;
  const other = m.from === "probe" ? SERVER : PROBE;
  const limit = subject.monitor.timeoutMs / 1000;
  return (
    <div className={cx(sh.split, s.handshake)}>
      <div className={cx(s.exchange, !silent && s.roomy)}>
        <Exchange
          stations={[
            { id: "probe", name: "Probe", sub: "port 49152" },
            { id: "server", name: "Server", sub: `port ${p.port}` },
          ]}
          messages={steps}
          at={at}
          auto={seq.auto}
          selected={shown}
          onSelect={(i) => {
            seq.pick(steps.length);
            setPicked(i);
          }}
          label="The TCP handshake"
        />
        {!silent && (
          <span className={s.timed} data-done={at >= 2 || undefined} aria-hidden="true">
            <span>
              timed:
              <br />1 trip
            </span>
          </span>
        )}
      </div>
      <div>
        <dl className={s.numbers}>
          <div>
            <dt>Flags</dt>
            <dd>{m.flags}</dd>
          </div>
          <div style={{ "--c": own } as CSSProperties}>
            <dt>Sequence number</dt>
            <dd>{m.seq === null ? "none" : fmt(m.seq)}</dd>
          </div>
          <div style={{ "--c": other } as CSSProperties} data-none={m.ack === null || undefined}>
            <dt>Acknowledgement</dt>
            <dd>{m.ack === null ? "none" : fmt(m.ack)}</dd>
          </div>
        </dl>
        {silent ? (
          <div className={s.clock}>
            <p>Seconds since the first SYN</p>
            <div className={s.seconds} aria-hidden="true" style={{ "--n": limit } as CSSProperties}>
              <i style={{ "--k": at >= steps.length ? 1 : (synTimes(limit, linear)[at] ?? 0) / limit } as CSSProperties} />
              {synTimes(limit, linear).map((t, i) => (
                <b key={t} style={{ left: `${(t / limit) * 100}%` }} data-on={i <= at || undefined} data-sel={i === shown || undefined}>
                  {t}
                </b>
              ))}
              <b className={s.end} data-on={at >= steps.length || undefined}>{limit}</b>
            </div>
            <div className={cx(sh.tabs, s.kernel)} role="group" aria-label="How often the SYN is sent again">
              {([[false, "Wait doubles"], [true, "Linux 6.5 and later"]] as const).map(([v, name]) => (
                <button
                  key={name}
                  type="button"
                  aria-pressed={linear === v}
                  onClick={() => {
                    setLinear(v);
                    setPicked(0);
                    seq.pick(99);
                  }}
                >
                  {name}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className={s.streams} aria-hidden="true">
            <Stream who="Probe's numbers" color={PROBE} start={A} data={steps.length > 3} sent={at > 3 ? 2 : at > 0 || seq.auto ? 1 : 0} confirmed={at >= 2} />
            {broken ? <p className={s.noStream}>The server opens no stream of its own.</p> : <Stream who="Server's numbers" color={SERVER} start={B} data={false} sent={at > 1 ? 1 : 0} confirmed={at >= 3} />}
          </div>
        )}
        <p className={cx(sh.explain, s.says)}>{m.says}</p>
      </div>
    </div>
  );
}

/** One direction's bytes as they are counted: outlined when sent, filled when the other side has confirmed them. */
function Stream({ who, color, start, data, sent, confirmed }: { who: string; color: string; start: number; data: boolean; sent: number; confirmed: boolean }) {
  return (
    <div className={s.stream} style={{ "--c": color } as CSSProperties}>
      <span>
        {who}
        <small>{confirmed ? `confirmed, next is ${fmt(start + 1)}` : sent > 0 ? "sent, not confirmed" : "not started"}</small>
      </span>
      <div>
        <i data-state={confirmed ? "confirmed" : sent > 0 ? "sent" : undefined}>
          <b>{fmt(start)}</b>
          <small>SYN</small>
        </i>
        <i data-state={sent > 1 ? "sent" : undefined} data-wide>
          <b>{data ? `${fmt(start + 1)} to ${fmt(start + DATA)}` : fmt(start + 1)}</b>
          <small>{data ? "data" : "first byte of data"}</small>
        </i>
      </div>
    </div>
  );
}

/* ---------- 2. the packet: RFC 791, RFC 9293, RFC 8446 section 5 ---------- */

type LayerId = "ip" | "tcp" | "tls" | "http";
type Layer = { id: LayerId; name: string; color: string; head: number; body: number; tail: number; says: string };

function layersOf(tls: boolean): Layer[] {
  const inner = tls ? TLS_RECORD : SIZE.http;
  const all: (Layer | false)[] = [
    { id: "ip", name: "IP", color: "var(--ph-dns)", head: SIZE.ip, body: SIZE.tcp + inner, tail: 0, says: "IP brings one packet to the right computer. It may lose it, and doesn't say so." },
    { id: "tcp", name: "TCP", color: "var(--ph-connect)", head: SIZE.tcp, body: inner, tail: 0, says: "TCP puts the data back in order and sends again what was lost." },
    tls && { id: "tls", name: "TLS", color: "var(--ph-tls)", head: SIZE.tlsHead, body: SIZE.http, tail: SIZE.tlsTail, says: "TLS encrypts the content. Any change on the way is noticed." },
    { id: "http", name: "HTTP", color: "var(--ph-ttfb)", head: 0, body: SIZE.http, tail: 0, says: "HTTP is the question itself: which page, from which site." },
  ];
  return all.filter((l): l is Layer => l !== false);
}

/** Example bytes of an encrypted record: any bytes look like this to somebody without the key. */
const NOISE = Array.from({ length: 64 }, (_, i) => (((i * 167 + 91) ^ (i * 29)) & 255).toString(16).padStart(2, "0"));

function Packet({ host, lane, moving, onDone, port, tls, subject }: SceneProps & { port: number; tls: boolean }) {
  const layers = layersOf(tls);
  const n = layers.length;
  const total = totalSize(tls);
  // It is wrapped from the inside out, then sent as one: the last layer is added around the others.
  const seq = useSequence(n, { moving, ms: 1400, onDone });
  const wrapped = seq.auto ? seq.at + 1 : n;
  const [open, setOpen] = useState(n);
  const [sel, setSel] = useState<LayerId | null>(null);
  const [outside, setOutside] = useState(false);
  const shownLayer = layers.find((l) => l.id === sel) ?? (seq.auto ? layers[Math.max(0, n - wrapped)]! : layers[0]!);
  const ip = lane?.result?.resolvedIp ?? (isAddress(host) ? host : host === "kalive.dev" ? "104.21.50.87" : null);
  const to = ip && !ip.includes(":") ? ip : "192.0.2.80";
  const v6 = ip?.includes(":") ?? false;
  const stop = () => seq.pick(n);
  const show = (l: Layer, i: number) => {
    stop();
    setSel(l.id);
    // Picking the innermost layer in view opens it.
    if (i === open - 1 && open < n && !(outside && layers[open]!.id === "http" && tls)) setOpen(open + 1);
  };
  const secret = outside && tls;
  const canOpen = open < n && !(secret && open === n - 1);
  let indent = 0;
  return (
    <div>
      <div className={s.packetBar}>
        <p>
          One packet of {total} bytes, drawn to scale
        </p>
        <div className={s.acts}>
          {tls && (
            <button type="button" aria-pressed={outside} onClick={() => { stop(); setOutside(!outside); if (!outside) setSel(null); }}>
              Seen on the way
            </button>
          )}
          <button type="button" onClick={() => { stop(); setSel(layers[Math.max(0, open - 2)]!.id); setOpen(Math.max(1, open - 1)); }} disabled={open === 1}>
            Close a layer
          </button>
          <button type="button" onClick={() => { stop(); setSel(layers[open]!.id); setOpen(open + 1); }} disabled={!canOpen}>
            Open a layer
          </button>
        </div>
      </div>
      <div className={s.nest} role="group" aria-label="The layers of the packet, outermost first">
        {layers.map((l, i) => {
          const from = indent;
          indent += l.head;
          const there = i >= n - wrapped;
          const hidden = i >= open;
          const closed = i === open - 1 && i < n - 1;
          const unreadable = secret && l.id === "http";
          const size = l.head + l.body + l.tail;
          const next = layers[i + 1];
          return (
            <button
              key={l.id}
              type="button"
              className={s.layer}
              data-there={there || undefined}
              data-hidden={hidden || undefined}
              data-new={(seq.auto && i === n - wrapped) || undefined}
              aria-pressed={shownLayer.id === l.id && !hidden && !(secret && sel === null)}
              aria-label={`${l.name}, ${size} bytes${unreadable ? ", not readable on the way" : ""}`}
              disabled={hidden}
              onClick={() => show(l, i)}
              style={{ "--c": l.color, "--next": next?.color ?? l.color, "--from": `${(from / total) * 100}%`, "--size": `${(size / total) * 100}%`, "--i": i } as CSSProperties}
            >
              {l.head > 0 && (
                <i className={s.head} style={{ width: `${(l.head / size) * 100}%` }}>
                  <b>{l.head > 10 ? l.name : ""}</b>
                  <small>{l.head}</small>
                </i>
              )}
              <i className={cx(s.body, closed && s.closed, unreadable && s.noise, l.head === 0 && s.core)}>
                {unreadable ? (
                  NOISE.join(" ")
                ) : l.head === 0 ? (
                  <>
                    <b>HTTP</b> <span>GET / from {host}</span>
                  </>
                ) : closed ? (
                  <span>{l.body} bytes inside</span>
                ) : (
                  <span>
                    {l.id === "tls" && <b>TLS</b>} carries {l.body} bytes
                  </span>
                )}
              </i>
              {l.tail > 0 && (
                <i className={s.head} style={{ width: `${(l.tail / size) * 100}%` }}>
                  <b className={s.wideOnly}>check</b>
                  <small>{l.tail}</small>
                </i>
              )}
            </button>
          );
        })}
      </div>
      <div className={s.opened}>
        {secret && sel === null ? (
          <div className={s.seen}>
            <p>
              Everyone who passes the packet on can read the addresses, the ports and the size. The page that is asked for, and the answer, look like random bytes. The name of the site was readable in the first TLS message.
            </p>
            <dl>
              <div><dt>From</dt><dd>{PROBE_IP}, port 49152</dd></div>
              <div><dt>To</dt><dd>{to}, port {port}</dd></div>
              <div><dt>Size</dt><dd>{total} bytes</dd></div>
              <div><dt>Content</dt><dd>not readable</dd></div>
            </dl>
          </div>
        ) : (
          <>
            <p className={s.purpose}>{shownLayer.says}</p>
            {shownLayer.id === "ip" && <Bytes key="ip" title={v6 ? "IPv4 header, with an example address" : "IPv4 header, 20 bytes"} fields={ipFields(total, to, to !== ip)} first={11} label="Fields of the IP header" compact />}
            {shownLayer.id === "tcp" && <Bytes key="tcp" title="TCP header, 20 bytes without options" fields={tcpFields(port)} first={2} label="Fields of the TCP header" compact />}
            {shownLayer.id === "tls" && (
              <>
                <Bytes key="tls" title="TLS record header, 5 bytes" fields={TLS_FIELDS} label="Fields of the TLS record" compact />
                <p className={s.left}>After the content come 17 encrypted bytes: 1 for the real type, 16 to detect any change.</p>
              </>
            )}
            {shownLayer.id === "http" && (
              <>
                <dl className={s.request}>
                  <div><dt>Method</dt><dd>{subject.monitor.target === null ? "GET" : "GET, for example"}</dd></div>
                  <div><dt>Site</dt><dd>{host}</dd></div>
                  <div><dt>Path</dt><dd>{subject.monitor.target === null ? "/" : "/, for example"}</dd></div>
                </dl>
                <p className={s.left}>{secret ? "On the way this is unreadable. Only the two ends have the key." : `The server opens the layers one by one until this is left.${tls ? " HTTP/2 sends the same content in a shorter, binary form." : ""} The step "First byte" shows the whole request.`}</p>
              </>
            )}
          </>
        )}
      </div>
      <p className={s.left}>
        Example sizes. Left out: {v6 ? "this round used IPv6, whose header has 40 bytes; " : ""}TCP options, often 12 bytes more, and the wrapper of each local network.
      </p>
    </div>
  );
}

/* ---------- 3. the way: RFC 791 section 3.2, RFC 1812 sections 5.2.1 and 5.3.1, RFC 792 for the message at zero ---------- */

type Node = { id: string; x: number; y: number; name: string };
const NODES: Node[] = [
  { id: "probe", x: 5, y: 40, name: "Probe" },
  { id: "r1", x: 23, y: 22, name: "1" },
  { id: "r2", x: 41, y: 22, name: "2" },
  { id: "r3", x: 59, y: 22, name: "3" },
  { id: "r4", x: 77, y: 22, name: "4" },
  { id: "server", x: 95, y: 40, name: "Server" },
  { id: "b1", x: 68, y: 78, name: "5" },
  { id: "b2", x: 32, y: 78, name: "6" },
];
const node = (id: string) => NODES.find((n) => n.id === id)!;
type Hop = { from: string; to: string; ttl: number; kind: "out" | "back" | "drop" };

/** Every hop of a packet that starts with this TTL, and of what comes back. */
function hopsOf(start: number): Hop[] {
  const out = ["probe", "r1", "r2", "r3", "r4", "server"];
  const hops: Hop[] = [];
  let ttl = start;
  for (let i = 1; i < out.length; i++) {
    hops.push({ from: out[i - 1]!, to: out[i]!, ttl, kind: "out" });
    if (i < out.length - 1 && --ttl === 0) {
      for (let k = i; k > 0; k--) hops.push({ from: out[k]!, to: out[k - 1]!, ttl: 64 - (i - k), kind: "drop" });
      return hops;
    }
  }
  const back = ["server", "b1", "b2", "probe"];
  back.slice(1).forEach((to, i) => hops.push({ from: back[i]!, to, ttl: 64 - i, kind: "back" }));
  return hops;
}

const ROUTES = [
  { name: "Within Frankfurt", km: 20 },
  { name: "Frankfurt to Virginia", km: greatCircle("fra", "iad") },
  { name: "Frankfurt to Singapore", km: greatCircle("fra", "sin") },
].map((r) => ({ ...r, km: Math.round(r.km / 20) * 20 }));
const FAR = 12_000;

function Way({ lane, city, subject, moving, onDone }: SceneProps) {
  const [start, setStart] = useState(64);
  const hops = hopsOf(start);
  const seq = useSequence(hops.length, { moving, ms: 850, onDone });
  const at = seq.auto ? seq.at : hops.length;
  const [picked, setPicked] = useState<string | null>(null);
  const [km, setKm] = useState(ROUTES[1]!.km);
  const now = seq.auto ? hops[at] : undefined;
  const dropped = start === 3;
  const passed = (id: string) => hops.slice(0, at).find((h) => h.to === id && h.kind !== "drop");

  const says = (() => {
    const id = picked ?? (now ? now.to : dropped ? "r3" : "");
    if (id === "probe" && picked) return "The probe sets the destination address and a TTL of 64. It doesn't know the way and doesn't need to.";
    if (id === "server" && picked) return "The server sends its answer as a new packet, with the probe's address as destination. It may take another way back.";
    const h = hops.find((x) => x.to === id && x.kind !== "drop");
    if (dropped && id === "r3") return "Router 3 lowers the TTL from 1 to 0 and drops the packet. It usually sends back an ICMP message about it. The tool traceroute finds the routers on a way like this.";
    if (dropped && h === undefined && id.startsWith("r")) return `Router ${node(id).name} never gets this packet. It was dropped before.`;
    if (id.startsWith("r") && h) return `Router ${node(id).name} reads the destination address, looks up which neighbour is next, and lowers the TTL from ${h.ttl} to ${h.ttl - 1}. It doesn't look at the data inside.`;
    if (id.startsWith("b")) return `Router ${node(id).name} is on the way back. Each packet is sent on by its destination address alone, so the two directions can differ.`;
    return "Each router decides only about the next hop. The TTL, lowered by one each time, makes sure that no packet circles forever.";
  })();

  const measured = lane && lane.failedAt !== "tcp" ? segOf(lane, "tcp")?.ms : undefined;
  const reach = measured ? maxReach(measured) : null;
  const ms = minTrip(km);
  const shortest = ms < 1 ? ms.toFixed(1) : fmt(Math.round(ms));
  const here = lane ? city(lane.region) : "";
  return (
    <div>
      <div className={s.net} role="group" aria-label="The routers on the way">
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
          {hopsOf(64).map((h, i) => {
            const on = hops.slice(0, at).some((x) => (x.from === h.from && x.to === h.to) || (x.from === h.to && x.to === h.from));
            return <line key={i} x1={node(h.from).x} y1={node(h.from).y} x2={node(h.to).x} y2={node(h.to).y} data-on={on || undefined} data-kind={h.kind} />;
          })}
        </svg>
        {NODES.map((nd) => {
          const end = nd.id === "probe" || nd.id === "server";
          const h = passed(nd.id);
          const dead = dropped && nd.id === "r3" && h;
          return (
            <button
              key={nd.id}
              type="button"
              className={cx(s.node, end && s.endNode)}
              data-on={h !== undefined || undefined}
              data-dead={dead || undefined}
              aria-pressed={picked === nd.id}
              aria-label={end ? nd.name : `Router ${nd.name}${h ? `, TTL ${h.ttl - 1}` : ""}`}
              onClick={() => {
                seq.pick(hops.length);
                setPicked(nd.id);
              }}
              style={{ left: `${nd.x}%`, top: `${nd.y}%` }}
            >
              <b>{nd.name}</b>
              {!end && <small>{h ? `TTL ${h.ttl - 1}` : ""}</small>}
            </button>
          );
        })}
        {now && (
          <i
            key={at}
            className={s.mover}
            data-kind={now.kind}
            aria-hidden="true"
            style={{ "--x0": `${node(now.from).x}%`, "--y0": `${node(now.from).y}%`, "--x1": `${node(now.to).x}%`, "--y1": `${node(now.to).y}%` } as CSSProperties}
          />
        )}
      </div>
      <div className={s.wayText}>
        <p>{says}</p>
        <div className={sh.tabs} role="group" aria-label="TTL at the start">
          {[64, 3].map((t) => (
            <button key={t} type="button" aria-pressed={start === t} onClick={() => { setStart(t); setPicked(null); seq.replay(); if (!moving) seq.pick(99); }}>
              Start with TTL {t}
            </button>
          ))}
        </div>
      </div>

      <div className={s.distance}>
        <div className={s.routes} role="group" aria-label="Distance">
          {ROUTES.map((r) => (
            <button key={r.name} type="button" aria-pressed={km === r.km} onClick={() => setKm(r.km)}>
              {r.name}
            </button>
          ))}
        </div>
        <p className={s.floor}>
          <b>{fmt(km)} km</b> <span>at least {shortest} ms there and back, calculated</span>
        </p>
        <div className={s.ruler}>
          <div className={s.scale} aria-hidden="true">
            <i style={{ width: `${(km / FAR) * 100}%` }} />
            {reach !== null && reach < FAR && <b style={{ left: `${(reach / FAR) * 100}%` }} />}
          </div>
          <input type="range" min={20} max={FAR} step={20} value={km} onChange={(e) => setKm(Number(e.target.value))} aria-label="Distance in kilometres" aria-valuetext={`${fmt(km)} km, at least ${shortest} ms`} />
        </div>
        <p className={s.meaning}>
          {reach !== null ? (
            <>
              <i aria-hidden="true" /> <b>Measured in this round:</b> {here} connected in {measured} ms. In that time light in glass covers about {fmt(reach)} km and back, so the server can hardly be further away.{" "}
              {subject.kind !== "own" && "Cloudflare announces this address from many places at once, called anycast, and routing usually leads to a near one."}
            </>
          ) : (
            "Light in glass covers about 200,000 km in a second. In glass fibre, no trip can be shorter than this. Only a nearer server makes it shorter."
          )}
        </p>
      </div>
    </div>
  );
}
