import { useState } from "react";
import { cx } from "../../landing/motion";
import { isAddress } from "../round";
import { Frame } from "./Frame";
import { Choice, ErrorClass, Recorded, Sealable, Trace, type Leg } from "./parts";
import { useSequence, type SceneProps } from "./scene";
import { expiredHandshake, G, handshake, P, power, powers } from "./tls";
import s from "./Tls.module.css";

const DAY = 86_400_000;
const day = (t: number) => new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
type Tab = "messages" | "key" | "certificate" | "versions";
const TABS: [Tab, string][] = [["messages", "Messages"], ["key", "Key"], ["certificate", "Certificate"], ["versions", "Versions"]];

export function Tls(props: SceneProps) {
  const { host, lane, subject, moving, broken, onDone } = props;
  const expired = broken === "expired-cert";
  const checkedAt = Date.parse(subject.round.scheduledAt);
  const recorded = expired || !lane?.result?.tlsNotAfter ? null : Date.parse(lane.result.tlsNotAfter);
  const until = recorded ?? checkedAt + (expired ? -1 : 60) * DAY;
  const list = (expired ? expiredHandshake : handshake)(host, day(until));
  const [tab, setTab] = useState<Tab>("messages");
  const seq = useSequence(list.length, { moving, ms: (i) => list[i]!.ms, onDone });
  const [picked, setPicked] = useState<number | null>(null);
  const [part, setPart] = useState<number | null>(null);
  const [outside, setOutside] = useState(false);
  const resting = expired ? 3 : 0;
  const shown = picked ?? (seq.auto ? Math.min(seq.at, list.length - 1) : resting);
  const message = list[shown]!;

  return (
    <Frame
      tabs={TABS}
      tab={tab}
      onTab={setTab}
      onReplay={tab === "messages" && moving ? () => { setPicked(null); setPart(null); seq.replay(); } : undefined}
    >
      {tab === "messages" && (
        <div>
          <div className={s.ends}>
            <b>Probe</b>
            <Choice label="Where to read the messages" options={[["ends", "Read at the ends"], ["way", "Read on the way"]]} value={outside ? "way" : "ends"} onPick={(v) => setOutside(v === "way")} />
            <b>Server</b>
          </div>
          <div className={s.wire} role="group" aria-label={outside ? "The handshake, as someone on the way sees it" : "The handshake, as both ends read it"}>
            {list.map((m, i) => {
              const state = i < seq.at ? "done" : i === seq.at && seq.auto ? "going" : "ahead";
              const closed = m.sealed && (outside || state === "going");
              return (
                <div key={i} className={s.slot}>
                  {i === 2 && (
                    <p className={s.border} data-on={seq.at >= 2 || undefined}>
                      <span>Both sides can compute the secret. Encrypted from here on.</span>
                    </p>
                  )}
                  <button
                    type="button"
                    className={cx(s.message, m.bad && s.bad)}
                    data-from={m.from}
                    data-phase={state}
                    data-sealed={m.sealed || undefined}
                    aria-pressed={shown === i}
                    aria-label={`${m.name}, from the ${m.from}, ${m.sealed ? "encrypted" : "readable on the way"}`}
                    onClick={() => { seq.pick(list.length); setPicked(i); setPart(null); }}
                  >
                    <i className={s.behind} />
                    <span className={s.packet}>
                      <b><Sealable text={m.name} closed={closed} /></b>
                      <span className={s.contents}>
                        {m.parts.map((p) => <span key={p.name}><Sealable text={p.value} closed={closed} /></span>)}
                      </span>
                    </span>
                    <i className={s.ahead} />
                  </button>
                </div>
              );
            })}
            {expired && (
              <p className={cx(s.border, s.end)} data-on={seq.at >= list.length || undefined}>
                <span>The connection closes. No request is sent.</span>
              </p>
            )}
          </div>
          <div className={s.detail}>
            <div className={s.parts} role="group" aria-label={`What ${message.name} holds`}>
              {message.parts.map((p, i) => (
                <button key={p.name} type="button" aria-pressed={part === i} onClick={() => { if (seq.auto) seq.pick(list.length); setPicked(shown); setPart(part === i ? null : i); }}>
                  {p.name}
                </button>
              ))}
            </div>
            {expired && !seq.auto && picked === null ? (
              <Recorded id="expired-cert">
                The probe stops at the certificate and sends no request. <code className={s.plain}>curl -k</code>, or a click past the warning in a browser, would go on. The probe doesn't.
              </Recorded>
            ) : (
              <p>
                <b>{part === null ? message.name : message.parts[part]!.name}</b> {part === null ? message.says : message.parts[part]!.says}
              </p>
            )}
          </div>
        </div>
      )}
      {tab === "key" && <Key moving={moving} />}
      {tab === "certificate" && <Certificate host={host} until={until} recorded={recorded !== null} checkedAt={checkedAt} expired={expired} />}
      {tab === "versions" && <Versions host={host} moving={moving} />}
    </Frame>
  );
}

/* ---------- the key exchange, with numbers small enough to follow ---------- */

const SUP = (n: number) => <sup>{n}</sup>;

function Strip({ path, moving, label }: { path: number[]; moving: boolean; label: string }) {
  const end = path.at(-1)!;
  return (
    <div className={s.strip} role="img" aria-label={label} data-moving={moving || undefined} key={path.join()}>
      {Array.from({ length: P - 1 }, (_, i) => {
        const at = path.indexOf(i + 1);
        return (
          <i key={i} data-hop={at >= 0 || undefined} data-end={i + 1 === end || undefined} style={{ animationDelay: `${Math.max(0, at) * 80}ms` }}>
            {i + 1}
          </i>
        );
      })}
    </div>
  );
}

function Side({ name, secret, onSecret, mine, theirs, moving }: { name: string; secret: number; onSecret(n: number): void; mine: number; theirs: number; moving: boolean }) {
  const shared = power(theirs, secret);
  return (
    <div className={s.side}>
      <div className={s.secret}>
        <span><b>{name}</b><small>secret number, never sent</small></span>
        <span className={s.stepper}>
          <button type="button" aria-label={`Lower the secret number of the ${name.toLowerCase()}`} disabled={secret <= 2} onClick={() => onSecret(secret - 1)}>−</button>
          <output>{secret}</output>
          <button type="button" aria-label={`Raise the secret number of the ${name.toLowerCase()}`} disabled={secret >= 20} onClick={() => onSecret(secret + 1)}>+</button>
        </span>
      </div>
      <p>Public half: {G}{SUP(secret)} leaves <b>{mine}</b></p>
      <Strip path={powers(G, secret)} moving={moving} label={`${G} multiplied ${secret} times lands on ${mine}`} />
      <p>With the other half: {theirs}{SUP(secret)} leaves <b className={s.same}>{shared}</b></p>
      <Strip path={powers(theirs, secret)} moving={moving} label={`${theirs} multiplied ${secret} times lands on ${shared}`} />
    </div>
  );
}

function Key({ moving }: { moving: boolean }) {
  const [a, setA] = useState(6);
  const [b, setB] = useState(15);
  const A = power(G, a);
  const B = power(G, b);
  return (
    <div className={s.key}>
      <p className={s.rule}>Multiply {G} by itself as often as the secret number says. Keep only the remainder after dividing by {P}.</p>
      <div className={s.sides}>
        <Side name="Probe" secret={a} onSecret={setA} mine={A} theirs={B} moving={moving} />
        <div className={s.between}>
          <b>On the way</b>
          <span data-dir="right"><code>{A}</code></span>
          <span data-dir="left"><code>{B}</code></span>
          <small>Anyone can read {A} and {B}. Neither secret number is sent.</small>
        </div>
        <Side name="Server" secret={b} onSecret={setB} mine={B} theirs={A} moving={moving} />
      </div>
      <p className={s.foot}>
        Both end at <b>{power(B, a)}</b>, the shared secret. A listener has to find a secret number first. Here that takes at most 22 tries. Real numbers have about 77 digits, and no known method does it in useful time on today's computers.
      </p>
      <p className={s.quiet}>Simplified: X25519 uses points on a curve in place of these powers. Left out: ML-KEM, the second method, which works differently.</p>
    </div>
  );
}

/* ---------- the certificate and its three checks ---------- */

type Check = "dates" | "name" | "chain";
// The order of x509.Certificate.Verify in Go: dates, name, chain. Classes: pkg/checks/classify.go.
const CHECKS: { id: Check; name: string; error: string; ok: string; bad: string }[] = [
  { id: "dates", name: "Is it valid today?", error: "TLS_EXPIRED", ok: "The time of the check lies between the two dates in the certificate.", bad: "The time of the check lies after the last date. A date that hasn't started yet gives the same class." },
  { id: "name", name: "Is it for this host?", error: "TLS_HOSTNAME", ok: "The host the probe asked for is listed in the certificate.", bad: "The certificate is valid, but for another name. Often a server falls back to its default site." },
  { id: "chain", name: "Is the signer known?", error: "TLS_UNTRUSTED", ok: "Each certificate is signed by the next. The last is a root certificate the probe already has in its own list.", bad: "The signatures don't lead to a root in the probe's list. A self-signed certificate ends like this, and so does a missing middle one." },
];

function Certificate({ host, until, recorded, checkedAt, expired }: { host: string; until: number; recorded: boolean; checkedAt: number; expired: boolean }) {
  const [sel, setSel] = useState<Check>("dates");
  const [fails, setFails] = useState<Check | null>(expired ? "dates" : null);
  const check = CHECKS.find((c) => c.id === sel)!;
  const bad = fails === sel;
  const last = fails === "dates" ? checkedAt - DAY : expired ? checkedAt + 60 * DAY : until;
  const named = fails === "name" ? "www.example.com" : host;
  const seen = !expired && host === "kalive.dev"; // curl -v, 1 January 2027
  const issuer = fails === "chain" ? "itself" : seen ? "WE6, Google Trust Services" : "Example CA 1";
  const rows: [string, string, Check | null][] = [
    ["Name", named, "name"],
    ["Valid until", `${day(last)}${recorded && fails !== "dates" ? ", recorded in this round" : ""}`, "dates"],
    ["Signed by", issuer, "chain"],
    ["Public key", "its private half stays on the server", null],
  ];
  return (
    <div className={s.cert}>
      <div>
        <dl className={s.paper}>
          {rows.map(([k, v, c]) => (
            <div key={k} data-on={c === sel || undefined} data-bad={(c !== null && c === fails) || undefined}>
              <dt>{k}</dt>
              <dd title={v}>{v}</dd>
            </div>
          ))}
        </dl>
        <p className={s.quiet}>{seen ? `${recorded ? "The date is from this round. " : ""}The name is an example, and its signer was read with curl on 1 January 2027.` : recorded ? "The date is real. The signer is an example." : "Example values."}</p>
      </div>
      <div className={s.checks} role="group" aria-label="What the probe checks">
        {CHECKS.map((c) => (
          <button key={c.id} type="button" aria-pressed={sel === c.id} onClick={() => { setSel(c.id); setFails(fails === null ? null : c.id); }}>
            <i data-bad={fails === c.id || undefined} aria-hidden="true" />
            {c.name}
            <small>{fails === c.id ? "fails" : "passes"}</small>
          </button>
        ))}
      </div>
      <div className={s.proof}>
        <div className={s.proofHead}>
          <b>{check.name}</b>
          <Choice label="Result of this check" options={[["ok", "Passes"], ["bad", "Fails"]]} value={bad ? "bad" : "ok"} onPick={(v) => setFails(v === "bad" ? sel : null)} />
        </div>
        <div className={s.exhibit}>
          {sel === "dates" && <Days left={Math.floor((last - checkedAt) / DAY)} />}
          {sel === "name" && <Names asked={host} listed={named} />}
          {sel === "chain" && <Chain known={!bad} leaf={host} signer={seen ? "WE6" : "Example CA 1"} />}
        </div>
        {bad ? <ErrorClass name={check.error}>{check.bad}</ErrorClass> : <p>{check.ok}</p>}
      </div>
    </div>
  );
}

/** One cell is one day, or one week for a long time. */
function Days({ left }: { left: number }) {
  const past = left < 0;
  const unit = left > 150 ? 7 : 1;
  const n = past ? 30 : Math.min(160, Math.ceil(left / unit));
  return (
    <div className={s.days}>
      <div aria-hidden="true">
        {!past && <i data-now="" />}
        {Array.from({ length: n }, (_, i) => <i key={i} />)}
        {past && <><i data-over="" /><i data-now="" /></>}
      </div>
      <small>{past ? "The last 30 valid days, then the day it ended. The check came after it." : `${left.toLocaleString("en-US")} days left at the time of this check. One cell is a ${unit === 7 ? "week" : "day"}.`}</small>
    </div>
  );
}

function Names({ asked, listed }: { asked: string; listed: string }) {
  const cut = (t: string) => (t.length > 24 ? `${t.slice(0, 23)}…` : t);
  const a = [...cut(asked)];
  const b = [...cut(listed)];
  const n = Math.max(a.length, b.length);
  const row = (t: string[], other: string[]) => (
    <span style={{ gridTemplateColumns: `repeat(${Math.max(n, 16)}, minmax(0, 20px))` }} aria-hidden="true">
      {Array.from({ length: n }, (_, i) => <i key={i} data-diff={t[i] !== other[i] || undefined}>{t[i]}</i>)}
    </span>
  );
  return (
    <div className={s.names} role="img" aria-label={`Asked for ${asked}, listed ${listed}`}>
      <small>Asked for</small>
      {row(a, b)}
      <small>Listed{isAddress(asked) ? " address" : ""}</small>
      {row(b, a)}
    </div>
  );
}

function Chain({ known, leaf, signer }: { known: boolean; leaf: string; signer: string }) {
  return (
    <ol className={s.chain}>
      <li><b>{leaf}</b><small>sent by the server</small></li>
      {known && <li><b>{signer}</b><small>sent by the server</small></li>}
      <li data-missing={!known || undefined}><b>{known ? "Root certificate" : "No known root"}</b><small>{known ? "in the probe's own list" : "nothing to compare with"}</small></li>
    </ol>
  );
}

/* ---------- 1.3 and 1.2, to the same scale ---------- */

const TCP: Leg[] = [
  { from: 0, to: 1, t0: 0, t1: 0.5, color: "var(--ph-connect)", label: "TCP" },
  { from: 1, to: 0, t0: 0.5, t1: 1, color: "var(--ph-connect)" },
];
const tls = (t: number, down: string, up: string): Leg[] => [
  { from: 0, to: 1, t0: t, t1: t + 0.5, color: "var(--ph-tls)", label: down },
  { from: 1, to: 0, t0: t + 0.5, t1: t + 1, color: "var(--ph-tls)", label: up },
];
const http = (t: number, down: string): Leg[] => [
  { from: 0, to: 1, t0: t, t1: t + 0.5, color: "var(--ph-ttfb)", label: down },
  { from: 1, to: 0, t0: t + 0.5, t1: t + 1, color: "var(--ph-ttfb)", label: "Answer" },
];
const V13 = [...TCP, ...tls(1, "ClientHello", "ServerHello to Finished"), ...http(2, "Finished, request")];
const V12 = [...TCP, ...tls(1, "ClientHello", "ServerHello, Certificate"), ...tls(2, "Key, Finished", "Finished"), ...http(3, "Request")];
const RAILS = [{ name: "Probe" }, { name: "Server" }];

function Versions({ host, moving }: { host: string; moving: boolean }) {
  const [trip, setTrip] = useState(100);
  const play = moving ? 2600 : null;
  return (
    <div className={s.versions}>
      <h3>TLS 1.3 <span>the request leaves after 2 trips, {2 * trip} ms</span></h3>
      <Trace rails={RAILS} max={4.15} legs={V13} gap={64} playMs={play} until={4} label="TLS 1.3: one trip for TCP, one for TLS, then the request" />
      <h3>TLS 1.2 <span>the request leaves after 3 trips, {3 * trip} ms</span></h3>
      <Trace rails={RAILS} max={4.15} legs={V12} gap={64} playMs={play} until={4} label="TLS 1.2: one trip for TCP, two for TLS, then the request" />
      <p className={s.legend}><i data-c="tcp" />TCP <i data-c="tls" />TLS <i data-c="http" />Request and answer</p>
      <div className={s.trip}>
        <span>One trip there and back</span>
        <Choice<number> label="Time of one trip" options={[[20, "20 ms"], [100, "100 ms"], [200, "200 ms"]]} value={trip} onPick={setTrip} />
        <p>1.2 takes {trip} ms longer, because the probe has to wait for the server's Finished.</p>
      </div>
      <p className={s.quiet}>
        The probe accepts both, and the round doesn't record which was used.{host === "kalive.dev" ? " curl got 1.3 from kalive.dev on 1 January 2027." : ""} Left out: computing time, resumed sessions, and a second trip in TLS 1.3 when the server asks for another kind of key.
      </p>
    </div>
  );
}
