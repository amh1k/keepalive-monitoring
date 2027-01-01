import { useContext, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { cx } from "../../landing/motion";
import { breakOf } from "../breaks";
import { isAddress } from "../round";
import { Frame } from "./Frame";
import { dnsAnswer, dnsQuery, hex, labelsOf, typeOf, type Part } from "./packets";
import { Held, useSequence, type SceneProps } from "./scene";
import sh from "./scene.module.css";
import s from "./Dns.module.css";

/** Looked up on 1 January 2027. For any other name only its own address is known, and the rest is an example. */
const KNOWN = {
  host: "kalive.dev",
  ns: ["lamar", "lilyana"],
  nsNote: "lamar.ns.cloudflare.com and lilyana.ns.cloudflare.com",
  ips: ["104.21.50.87", "172.67.159.159"],
  tld: "ns-tld1 to 5",
  tldNote: "ns-tld1 to ns-tld5.charlestonroadregistry.com",
  ttl: 300,
};
const WRONG = "wwww";

type Zone = { name: string; asked: string; tld: string; ns: string[]; nsNote: string; tldNames: string; tldNote: string; ips: string[]; ttl: number; caption: string };

function zoneOf(host: string, resolvedIp: string | null, broken: boolean): Zone {
  const useKnown = host === KNOWN.host || isAddress(host) || labelsOf(host).length === 0;
  const name = useKnown ? KNOWN.host : labelsOf(host).join(".");
  const base = { name, asked: broken ? `${WRONG}.${name}` : name, tld: `.${labelsOf(name).at(-1)}`, ttl: KNOWN.ttl };
  if (useKnown) {
    return {
      ...base,
      ns: KNOWN.ns,
      nsNote: KNOWN.nsNote,
      tldNames: KNOWN.tld,
      tldNote: KNOWN.tldNote,
      ips: KNOWN.ips,
      caption: isAddress(host) ? `This target is an address and needs no lookup. The drawing shows ${KNOWN.host}.` : broken ? "An example name. The servers are the real ones of kalive.dev." : "Names, address and TTL as answered on 1 January 2027.",
    };
  }
  return {
    ...base,
    ns: ["ns1", "ns2"],
    nsNote: "such as ns1.example-dns.net",
    tldNames: `servers of ${base.tld}`,
    tldNote: "",
    ips: [resolvedIp ?? "192.0.2.80"],
    caption: resolvedIp ? "The address is from this round. Name servers and TTL are example values." : "Example values.",
  };
}

type View = "empty" | "stored" | "bytes";
type Line = { key: string; row: "ask" | 0 | 1 | 2 | "reply"; dir: "right" | "left"; label: string; says: ReactNode; bad?: boolean };

/** RFC 1034 sections 4.3.1 (recursive and not) and 5.3.3 (the resolver's steps), RFC 2308 section 2.1 for NXDOMAIN. */
function linesOf(z: Zone, walk: boolean, errorClass: string | null): Line[] {
  const ask: Line = {
    key: "ask",
    row: "ask",
    dir: "right",
    label: `Address of ${z.asked}?`,
    says: "The probe asks once and waits. The resolver is a DNS server that does the whole search for it. The question is one UDP packet to port 53. A second one asks for the IPv6 address at the same time.",
  };
  if (!walk) {
    return [
      ask,
      {
        key: "reply",
        row: "reply",
        dir: "left",
        label: z.ips[0]!,
        says: "The resolver still has the answer from an earlier question, so it asks nobody. The lookup is one short trip. This works until the TTL has run out.",
      },
    ];
  }
  const ns = `${z.ns[0]} or ${z.ns[1]}`;
  const steps: Line[] = [
    ask,
    { key: "q0", row: 0, dir: "right", label: `${z.asked}?`, says: "The resolver reads the name from its right end. It starts at a root server, the top of the tree. The addresses of the root servers are built into its software." },
    { key: "a0", row: 0, dir: "left", label: `Ask the ${z.tld} servers`, says: `The root server has no address for this name. It answers with the servers that are responsible for ${z.tld}. This kind of answer is called a referral. The resolver stores it.` },
    { key: "q1", row: 1, dir: "right", label: `${z.asked}?`, says: <>The same question again, one level down.{z.tldNote && <> These servers are {z.tldNote}.</>}</> },
    { key: "a1", row: 1, dir: "left", label: `Ask ${ns}`, says: `Another referral. The ${z.tld} servers list, for every domain that ends in ${z.tld}, which name servers are responsible for it. Here: ${z.nsNote}.` },
    { key: "q2", row: 2, dir: "right", label: `${z.asked}?`, says: "The third time, the question reaches a server that holds the domain's own records. The owner of the domain sets them there." },
  ];
  if (errorClass) {
    return [
      ...steps,
      { key: "a2", row: 2, dir: "left", label: "NXDOMAIN", bad: true, says: <>NXDOMAIN means: this name doesn't exist. It is a real answer from the responsible server, so asking another one wouldn't help.</> },
      { key: "reply", row: "reply", dir: "left", label: "NXDOMAIN", bad: true, says: <>The resolver passes the answer on. Without an address there is nothing to connect to, so the check ends here. Keepalive records <code>{errorClass}</code>.</> },
    ];
  }
  return [
    ...steps,
    { key: "a2", row: 2, dir: "left", label: z.ips[0]!, says: "Only this server gives the address. The resolver stores it too, for as many seconds as the TTL says." },
    { key: "reply", row: "reply", dir: "left", label: z.ips[0]!, says: <>The probe checks every address it got against a list of private and reserved ranges. If one of them is private, it doesn't connect and records <code>BLOCKED_UNSAFE_TARGET</code>.</> },
  ];
}

const FIELD_NOTE = {
  name: "The name this record belongs to.",
  ttl: "Time to live, in seconds. A resolver may store the record for this long. A low value makes a change of address spread quickly, a high one saves lookups.",
  class: "IN stands for internet. Nearly every record has it.",
  type: "A is an IPv4 address, AAAA an IPv6 address. NS names the responsible servers, MX the mail servers.",
  address: "What the lookup was for. The connection in the next step goes to this address.",
};
type FieldId = keyof typeof FIELD_NOTE;

export function Dns(p: SceneProps) {
  const [view, setView] = useState<View>("empty");
  const [run, setRun] = useState(0);
  const told = useRef(false);
  const done = () => {
    if (told.current) return;
    told.current = true;
    p.onDone();
  };
  const errorClass = p.broken === "wrong-name" ? breakOf(p.broken)!.errorClass : null;
  const z = zoneOf(p.host, p.lane?.result?.resolvedIp ?? null, errorClass !== null);
  const tabs: [View, string][] = errorClass
    ? [["empty", "The lookup"], ["bytes", "The bytes"]]
    : [["empty", "Nothing stored"], ["stored", "Answer stored"], ["bytes", "The bytes"]];
  return (
    <Frame<View> tabs={tabs} tab={view} onTab={setView} onReplay={view === "bytes" ? undefined : () => setRun((n) => n + 1)}>
      {view === "bytes" ? (
        <Message z={z} failed={errorClass !== null} />
      ) : (
        <Lookup key={`${view}-${run}`} {...p} onDone={view === "empty" ? done : () => {}} z={z} stored={view === "stored"} errorClass={errorClass} />
      )}
    </Frame>
  );
}

function Lookup({ z, stored, errorClass, moving, onDone, subject, city }: SceneProps & { z: Zone; stored: boolean; errorClass: string | null }) {
  const [age, setAge] = useState(88);
  const [byHand, setByHand] = useState(false);
  const left = Math.max(0, z.ttl - age);
  const walk = !stored || left === 0;
  const lines = linesOf(z, walk, errorClass);
  const seq = useSequence(stored ? 2 : 8, { moving, ms: 1350, onDone });
  const at = seq.auto ? seq.at : lines.length;
  const held = useContext(Held);
  const [picked, setPicked] = useState<string | null>(null);
  const field = picked?.startsWith("f:") ? (picked.slice(2) as FieldId) : null;
  const shown = lines.find((l) => l.key === picked) ?? lines[Math.min(at, lines.length - 1)]!;
  const has = (key: string) => lines.findIndex((l) => l.key === key) < at;

  // The TTL runs in real seconds, until it is moved by hand.
  const counting = stored && moving && !byHand && !held;
  useEffect(() => {
    if (!counting) return;
    const t = setInterval(() => setAge((a) => Math.min(z.ttl - 1, a + 1)), 1000);
    return () => clearInterval(t);
  }, [counting, z.ttl]);

  const pick = (key: string) => {
    seq.pick(lines.length);
    setPicked(key);
  };
  const lane = (key: string) => {
    const i = lines.findIndex((l) => l.key === key);
    const l = lines[i];
    if (!l) return <span className={s.none} aria-hidden="true" />;
    return (
      <button
        type="button"
        className={cx(s.lane, l.bad && s.bad)}
        data-dir={l.dir}
        data-state={i < at ? "done" : i === at ? "going" : "ahead"}
        aria-pressed={!field && shown.key === key}
        onClick={() => pick(key)}
      >
        <span>{l.label}</span>
        <i className={s.wire} aria-hidden="true" />
        <i className={s.packet} aria-hidden="true" />
      </button>
    );
  };

  const levels = [
    { server: "Root servers", does: "top of the tree", part: 2, slot: z.tld, value: z.tldNames },
    { server: `${z.tld} servers`, does: `list ${z.tld} domains`, part: 1, slot: `${z.name}`, value: z.ns.join(", ") },
    { server: "Its name servers", does: "hold its records", part: 0, slot: z.asked, value: errorClass ? "NXDOMAIN" : z.ips[0]! },
  ];
  const labels = labelsOf(z.asked);
  const pieces = [`${labels.slice(0, -1).join(".")}.`, labels.at(-1)!, "."];
  const trips = stored && !walk ? 0 : [0, 1, 2].filter((i) => has(`a${i}`)).length;
  const timed = subject.round.results.filter((r) => r.dnsMs !== null && r.errorClass === null);
  const slow = timed.reduce<(typeof timed)[number] | null>((a, b) => (a && a.dnsMs! >= b.dnsMs! ? a : b), null);
  const fast = timed.reduce<(typeof timed)[number] | null>((a, b) => (a && a.dnsMs! <= b.dnsMs! ? a : b), null);
  const differ = slow && fast && slow.dnsMs! > fast.dnsMs! + 20;

  return (
    <div className={s.lookup}>
      <div className={s.map} role="group" aria-label={`The lookup of ${z.asked}`} data-walk={walk || undefined}>
        <b className={s.hProbe}>Probe</b>
        <b className={s.hResolver}>Resolver</b>
        <span className={s.hTrips}>{walk ? `${trips} ${trips === 1 ? "trip" : "trips"} there and back` : "no trips"}</span>
        <b className={s.hServer}>Servers</b>

        <div className={s.ask}>{lane("ask")}</div>
        <div className={s.wait} aria-hidden="true">
          <i style={{ "--k": Math.min(1, at / lines.length) } as CSSProperties} />
          <span>{at >= lines.length ? "1 trip for the probe" : at > 0 ? "waiting" : ""}</span>
        </div>
        <div className={s.reply}>{lane("reply")}</div>

        {levels.map((l, i) => {
          const full = walk ? has(`a${i}`) : true;
          return (
            <div key={i} className={s.level} style={{ "--row": i + 2 } as CSSProperties}>
              <div className={cx(s.slot, full && s.full, i === 2 && errorClass && full && s.badSlot)}>
                {full ? (
                  <>
                    <small>{l.slot}</small>
                    <b>{l.value}</b>
                    {i === 2 && !errorClass && <small className={s.left}>{stored ? (walk ? "stored again" : `${left} s left`) : `TTL ${z.ttl} s`}</small>}
                  </>
                ) : (
                  <small>nothing stored</small>
                )}
              </div>
              <div className={s.lanes}>
                {walk ? (
                  <>
                    {lane(`q${i}`)}
                    {lane(`a${i}`)}
                  </>
                ) : (
                  <span className={s.unasked}>not asked</span>
                )}
              </div>
              <div className={s.server} data-on={has(`q${i}`) && walk ? true : undefined}>
                <b>{l.server}</b>
                <small>{l.does}</small>
                <span className={s.name} aria-hidden="true">
                  {pieces.map((t, k) => (
                    <i key={k} data-on={k === l.part || undefined}>{t}</i>
                  ))}
                </span>
              </div>
            </div>
          );
        })}
      </div>

      <div className={s.under}>
        <p className={s.says}>
          {field ? (
            <>
              <b>{field === "ttl" ? "TTL" : field[0]!.toUpperCase() + field.slice(1)}</b>. {FIELD_NOTE[field]}
            </>
          ) : (
            shown.says
          )}
        </p>
        <div>
          {errorClass ? (
            <p className={s.outcome}>
              No record. The check ends with <code>{errorClass}</code>.
            </p>
          ) : (
            <div className={s.record} data-ahead={!has("reply") && !has("a2") ? true : undefined} role="group" aria-label="The record in the answer">
              {(
                [
                  ["name", z.name],
                  ["ttl", String(stored && !walk ? left : z.ttl)],
                  ["class", "IN"],
                  ["type", typeOf(z.ips[0]!)],
                  ["address", z.ips[0]!],
                ] as [FieldId, string][]
              ).map(([id, v]) => (
                <button key={id} type="button" data-field={id} aria-pressed={field === id} onClick={() => pick(`f:${id}`)}>
                  <small>{id === "ttl" ? "TTL" : id === "address" ? "Address" : id[0]!.toUpperCase() + id.slice(1)}</small>
                  <span>{v}</span>
                </button>
              ))}
            </div>
          )}
          {stored ? (
            <>
              <label className={s.age}>
                <span>Stored {age} s ago</span>
                <input
                  type="range"
                  min={0}
                  max={360}
                  step={4}
                  value={age}
                  onChange={(e) => {
                    setByHand(true);
                    seq.pick(2);
                    setPicked(null);
                    setAge(Number(e.target.value));
                  }}
                  aria-valuetext={`${age} seconds ago, ${left === 0 ? "expired" : `${left} seconds left`}`}
                />
              </label>
              <p className={s.caption}>
                {left === 0
                  ? "Expired: the next question takes the long way again. Drag back to see the short one."
                  : differ
                    ? `This round: ${slow.dnsMs} ms in ${city(slow.region)}, ${fast.dnsMs === 0 ? "under 1" : fast.dnsMs} ms in ${city(fast.region)}. A stored answer can make that difference, but the cause isn't recorded.`
                    : "Each resolver stores answers for itself, so two cities can take very different times."}
              </p>
            </>
          ) : (
            <p className={s.caption}>
              {z.caption} {!errorClass && (labelsOf(z.name).length > 2 ? "Left out: some names have more levels." : "Left out: a resolver usually still has the first two answers stored, and many ask the upper servers only for the part they need, such as .dev.")}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

/* ---------- the message itself ---------- */

/** At most this many bytes of a part are drawn: a name can have 255. */
const MAX_BYTES = 44;
const clip = (b: number[]) => (b.length > MAX_BYTES ? b.slice(0, MAX_BYTES) : b);

function Message({ z, failed }: { z: Zone; failed: boolean }) {
  const [side, setSide] = useState<"query" | "answer">("query");
  const [sel, setSel] = useState("name");
  const parts: Part[] = side === "query" || failed ? dnsQuery(z.asked, typeOf(z.ips[0]!)) : dnsAnswer(z.name, z.ips, z.ttl);
  const shown = parts.find((p) => p.id === sel) ?? parts[0]!;
  const size = parts.reduce((n, p) => n + p.bytes.length, 0);
  const labels = labelsOf(z.asked);
  let room = 18;
  const visible = labels.flatMap((l) => {
    if (room <= 0) return [];
    const letters = l.slice(0, room);
    room -= letters.length + 1;
    return [{ size: l.length, letters, cut: letters.length < l.length }];
  });
  const whole = visible.length === labels.length && !visible.some((v) => v.cut);
  return (
    <div>
      <div className={s.labels}>
        <p>
          The name is sent without dots: each part starts with its length
        </p>
        <div className={s.letters} aria-hidden="true">
          {visible.map((l, i) => (
            <span key={i} className={s.label}>
              <i data-len>
                <b>{l.size}</b>
                <small>{hex(l.size)}</small>
              </i>
              {Array.from(l.letters, (c, k) => (
                <i key={k}>
                  <b>{c}</b>
                  <small>{hex(c.charCodeAt(0))}</small>
                </i>
              ))}
            </span>
          ))}
          <span className={s.label}>
            {whole ? (
              <i data-len>
                <b>0</b>
                <small>00</small>
              </i>
            ) : (
              <i className={s.cut}>
                <b>…</b>
              </i>
            )}
          </span>
        </div>
      </div>

      <div className={s.message}>
        <div>
          <div className={s.pickSide}>
            {!failed && (
              <div className={sh.tabs} role="group" aria-label="Message">
                <button type="button" aria-pressed={side === "query"} onClick={() => { setSide("query"); setSel("name"); }}>
                  Query
                </button>
                <button type="button" aria-pressed={side === "answer"} onClick={() => { setSide("answer"); setSel("address"); }}>
                  Answer
                </button>
              </div>
            )}
            <span>{failed ? `The query, ${size} bytes` : `${size} bytes`}</span>
          </div>
          <div className={s.hex} aria-hidden="true">
            {parts.flatMap((p) => [
              ...clip(p.bytes).map((b, i) => (
                <i key={`${p.id}-${i}`} data-tone={p.tone} data-on={p.id === shown.id || undefined} onClick={() => setSel(p.id)}>
                  {hex(b)}
                </i>
              )),
              ...(p.bytes.length > MAX_BYTES ? [<i key={`${p.id}-more`} className={s.more}>+{p.bytes.length - MAX_BYTES}</i>] : []),
            ])}
          </div>
        </div>
        <div>
          <div className={s.parts} role="group" aria-label="Parts of the message">
            {parts.map((p) => (
              <button key={p.id} type="button" data-tone={p.tone} aria-pressed={p.id === shown.id} onClick={() => setSel(p.id)}>
                <span>{p.name}</span>
                <small>{p.value}</small>
              </button>
            ))}
          </div>
          <p className={s.partNote}>{shown.note}</p>
        </div>
      </div>
    </div>
  );
}
