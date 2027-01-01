import { useState, type CSSProperties } from "react";
import { cx } from "../../landing/motion";
import { formatSeconds } from "../round";
import { arrivals, FIRST_WINDOW, MIB, SEGMENT, trips } from "./flight";
import { Frame } from "./Frame";
import { Choice, ErrorClass, Recorded } from "./parts";
import { useSequence, type SceneProps } from "./scene";
import s from "./Body.module.css";

type Tab = "trips" | "loss" | "read";
const SIZES: [number, string][] = [[2_000, "2 KB"], [100_000, "100 KB"], [1_000_000, "1 MB"]];
const FULL = trips(MIB);
/** Where the broken example stops: in the third trip, after this many of its packets. */
const CUT = { trip: 2, packets: 17 };
const num = (n: number) => n.toLocaleString("en-US");

export function Body(props: SceneProps) {
  const { moving, broken, onDone } = props;
  const stops = broken === "cut-body" || broken === "closed-body";
  const [tab, setTab] = useState<Tab>("trips");
  const [size, setSize] = useState(1_000_000);
  const sent = stops ? trips(1_000_000).slice(0, CUT.trip).concat(CUT.packets) : trips(size);
  const seq = useSequence(sent.length, { moving, ms: stops ? 2600 : 1350, onDone });
  return (
    <Frame
      tabs={[["trips", "Trips"], ["loss", "Lost packets"], ["read", "What is read"]]}
      tab={tab}
      onTab={setTab}
      onReplay={tab === "trips" && moving ? seq.replay : undefined}
    >
      {tab === "trips" && <Trips {...props} sent={sent} at={seq.at} auto={seq.auto} size={size} stops={stops} onSize={(n) => { setSize(n); seq.pick(trips(n).length); }} rest={() => seq.pick(sent.length)} />}
      {tab === "loss" && <Loss moving={moving} />}
      {tab === "read" && <Read />}
    </Frame>
  );
}

/* ---------- how many trips a page takes ---------- */

type TripsProps = SceneProps & { sent: number[]; at: number; auto: boolean; size: number; stops: boolean; onSize(n: number): void; rest(): void };

function Trips({ subject, broken, sent, at, auto, size, stops, onSize, rest }: TripsProps) {
  const [picked, setPicked] = useState<number | null>(null);
  const shown = picked !== null && picked < sent.length ? picked : auto ? Math.min(at, sent.length - 1) : null;
  const packets = sent.reduce((a, b) => a + b, 0);
  const more = sent.length - 1;
  const name = SIZES.find(([n]) => n === size)![1];
  return (
    <div>
      <div className={s.top}>
        {stops ? <b>Status 200, then the first {packets} packets</b> : <Choice<number> label="Size of the page" options={SIZES} value={size} onPick={(n) => { setPicked(null); onSize(n); }} />}
        <p>One cell is one packet with {num(SEGMENT)} bytes of the page. Each block is one trip. Together they hold 1 MiB, the most the probe reads.</p>
      </div>
      <div className={s.field} role="group" aria-label="Packets in each trip">
        {FULL.map((room, t) => {
          const n = sent[t] ?? 0;
          const state = n === 0 ? "empty" : t < at ? "done" : t === at && auto ? "going" : "ahead";
          const cut = stops && t === CUT.trip;
          return (
            <button
              key={t}
              type="button"
              disabled={n === 0}
              aria-pressed={shown === t}
              aria-label={n === 0 ? `Trip ${t + 1}, ${stops ? "not reached" : "not needed"}` : `Trip ${t + 1}, ${n} packets`}
              data-phase={state}
              style={{ "--cols": Math.ceil(room / 20) } as CSSProperties}
              onClick={() => { rest(); setPicked(t); }}
            >
              <small className={s.nr} aria-hidden="true">{t + 1}</small>
              <span className={s.packets} aria-hidden="true">
                {Array.from({ length: room }, (_, i) => (
                  <i key={i} data-on={i < n || undefined} data-cut={(cut && i >= n) || undefined} style={state === "going" && i < n ? { animationDelay: `${(i / n) * 700}ms` } : undefined} />
                ))}
              </span>
              <span className={s.count} aria-hidden="true">{n || ""}</span>
            </button>
          );
        })}
      </div>
      <div className={s.told}>
        {stops && !auto && picked === null ? (
          broken === "closed-body" ? (
            <ErrorClass name="UNKNOWN_ERROR">The server closed the connection before the page was complete. The status was 200, and the check still fails.</ErrorClass>
          ) : (
            <Recorded id="cut-body">
              The status was 200, but the page never ends. The probe waits until the limit of {formatSeconds(subject.monitor.timeoutMs)} and fails the check. If the server closes the connection halfway, the class is UNKNOWN_ERROR.
            </Recorded>
          )
        ) : shown !== null ? (
          <p><b>Trip {shown + 1}: {num(sent[shown]!)} packets.</b> {TRIP(shown, sent, stops)}</p>
        ) : (
          <p>
            <b>{name} takes {num(packets)} packets and {sent.length === 1 ? "one trip" : `${sent.length} trips`}.</b>{" "}
            {more === 0 ? "All of it comes with the first byte, so the body needs no trip of its own." : `The first comes with the first byte. The body adds ${more} more ${more === 1 ? "trip" : "trips"}.`}
          </p>
        )}
        <p className={s.quiet}>Calculated: {FIRST_WINDOW} packets first, then twice as many in each trip. Real networks differ. Left out: headers, encryption and compression.</p>
      </div>
    </div>
  );
}

const TRIP = (t: number, sent: number[], stops: boolean) => {
  if (t === 0) return "Nothing has shown yet how much the line can carry, so the server starts small. These packets come right behind the first byte.";
  if (stops && t === CUT.trip) return "Then nothing more arrives. Part of the page is missing.";
  if (t === sent.length - 1 && sent[t]! < FIRST_WINDOW * 2 ** t) return "The rest of the page. The server could have sent more in this trip.";
  return "The probe's system confirmed the last ones, so the server sends twice as many. This is called slow start.";
};

/* ---------- order and loss ---------- */

function Loss({ moving }: { moving: boolean }) {
  const [lost, setLost] = useState<number | null>(3);
  return <LossRun key={lost ?? 0} lost={lost} onLose={setLost} moving={moving} />;
}

function LossRun({ lost, onLose, moving }: { lost: number | null; onLose(n: number | null): void; moving: boolean }) {
  const list = arrivals(lost);
  const seq = useSequence(list.length, { moving, ms: (i) => (list[i]!.again ? 1500 : 650), onDone: () => {} });
  const seen = list.slice(0, seq.at);
  const now = seen.at(-1);
  const got = new Set(seen.map((a) => a.packet));
  const next = now?.next ?? 1;
  const behind = lost === null ? 0 : list.filter((a) => a.packet > lost && !a.again).length;
  return (
    <div className={s.loss}>
      <p className={s.ask}>Pick a packet to lose it on the way.</p>
      <div className={s.row}>
        <span>Sent</span>
        <div role="group" aria-label="Packet to lose">
          {Array.from({ length: 8 }, (_, i) => i + 1).map((p) => (
            <button key={p} type="button" aria-pressed={lost === p} aria-label={lost === p ? `Packet ${p}, lost. Pick to keep it` : `Lose packet ${p}`} onClick={() => onLose(lost === p ? null : p)}>{p}</button>
          ))}
        </div>
      </div>
      <div className={s.row}>
        <span>Arrives</span>
        <ol aria-label="Order of arrival">
          {list.map((a, i) => (
            <li key={i} data-phase={i < seq.at ? "done" : i === seq.at && seq.auto ? "going" : "ahead"} data-again={a.again || undefined} data-held={(a.packet > a.next) || undefined} data-plain={(!a.again && a.packet < a.next) || undefined}>
              <b>{a.packet}</b>
              <small>{a.again ? "again" : a.packet > a.next ? "early" : "in order"}</small>
            </li>
          ))}
        </ol>
      </div>
      <div className={cx(s.row, s.confirm)}>
        <span>Confirms</span>
        <ol aria-label="Next packet asked for after each arrival">
          {list.map((a, i) => (
            <li key={i} data-phase={i < seq.at ? "done" : "ahead"} data-repeat={(i > 0 && list[i - 1]!.next === a.next) || undefined}>next {a.next}</li>
          ))}
        </ol>
      </div>
      <div className={s.row}>
        <span>Passed on</span>
        <ol aria-label="Passed on to the probe">
          {Array.from({ length: 8 }, (_, i) => i + 1).map((p) => (
            <li key={p} data-place={p < next ? "ready" : got.has(p) ? "waits" : "gap"}><b>{p < next || got.has(p) ? p : ""}</b><small>{p < next ? "" : got.has(p) ? "waits" : ""}</small></li>
          ))}
        </ol>
      </div>
      <p className={s.why}>
        {lost === null ? (
          "Nothing is lost here. Two packets still arrive in the wrong order, and the numbers on them are enough to put them back."
        ) : behind >= 3 ? (
          <><b>Packet {lost} is missing.</b> Each packet that arrives after it repeats the same confirmation, "next {lost}". After three repeats the server sends {lost} again. The packets behind it wait until then.</>
        ) : (
          <><b>Packet {lost} is missing.</b> {behind === 0 ? "No packet follows" : `Only ${behind} ${behind === 1 ? "packet follows" : "packets follow"}`}, too few for three repeats. The server sends {lost} again when its timer runs out, which takes longer.</>
        )}
      </p>
      <p className={s.quiet}>TCP does this in the operating system, before the probe sees any data. Simplified: TCP numbers bytes, and newer methods can resend sooner.</p>
    </div>
  );
}

/* ---------- what the probe reads and keeps ---------- */

type Zone = "detail" | "keyword" | "limit" | "end";
const ZONES: { id: Zone; name: string; says: string }[] = [
  { id: "limit", name: "Up to 1 MiB is read", says: "The probe reads the page, counted after unpacking, and stops at 1 MiB. Then it closes the connection. The page itself is not stored." },
  { id: "keyword", name: "First 64 KiB searched", says: "Only for a keyword check: the text must stand, or must not stand, in the first 64 KiB. That is the top row." },
  { id: "detail", name: "First 512 bytes kept on a bad status", says: "Half of the first cell. Only when the status fails the check are these bytes saved with the result, so you can see the error message. For other failures a description of the error is saved." },
  { id: "end", name: "How the end is known", says: "In HTTP/2 the last frame has the flag END_STREAM. In HTTP/1.1 the header Content-Length gives the size, or the page comes in chunks and the last one is empty. If a server uses neither, the closed connection is the end, and a page that was cut off looks complete." },
];

function Read() {
  const [zone, setZone] = useState<Zone>("limit");
  return (
    <div className={s.read}>
      <div>
        <div className={s.sheet} data-zone={zone} role="img" aria-label="1 MiB as 1,024 cells. The top row is the first 64 KiB.">
          {Array.from({ length: 1024 }, (_, i) => <i key={i} />)}
        </div>
        <p className={s.quiet}>One cell is 1 KiB, one row is 64 KiB.</p>
      </div>
      <div>
        <div className={s.zones} role="group" aria-label="What the probe does with the page">
          {ZONES.map((z) => (
            <button key={z.id} type="button" aria-pressed={zone === z.id} onClick={() => setZone(z.id)}>{z.name}</button>
          ))}
        </div>
        <p className={s.says}>{ZONES.find((z) => z.id === zone)!.says}</p>
      </div>
    </div>
  );
}
