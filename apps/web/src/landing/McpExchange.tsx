import { useCallback, useMemo, useRef, useState } from "react";
import { Link as RouteLink } from "react-router";
import { API_URL } from "../api/client";
import { useMe } from "../auth/session";
import { features } from "../features";
import controls from "../styles/controls.module.css";
import ex from "./exhibit.module.css";
import { EXAMPLES, print, within, type Example, type Line, type Phrase, type Token, type Tone } from "./mcpExamples";
import { cx, makeClock, useExhibitMotion, type ExhibitMotion } from "./motion";
import s from "./McpExchange.module.css";
import { Wires, type Link } from "./McpWires";

/** Assistants that were tried with the live server, by name. While the list is empty the page shows nothing about it. */
export const WORKS_WITH: readonly string[] = [];

const ADDRESS = `${API_URL}/mcp`;

const READ_TOOLS = [
  ["list_monitors", "status, last check, each city"],
  ["get_monitor", "settings, timings, last rounds"],
  ["list_incidents", "start, end, cause"],
  ["get_incident", "timeline, alerts, suspected deploy"],
  ["list_deploys", "deploys of the last 48 hours"],
] as const;
const WRITE_TOOLS = ["create_monitor", "update_monitor", "pause_monitor", "resume_monitor", "acknowledge_incident"];
const NEVER = ["Passwords", "Tokens", "Ping URLs", "Request headers and bodies", "Names and addresses of alert channels"];

const CELL: Record<Tone, string | undefined> = { fact: s.factCell, bad: ex.fail, good: ex.ok };

/** How much of an example is on screen: letters of the question and the call, lines of the answer, phrases. */
type Frame = { i: number; asked: number; called: number; lines: number; phrases: number };
const whole = (i: number): Frame => ({ i, asked: Infinity, called: Infinity, lines: Infinity, phrases: Infinity });
const blank = (i: number): Frame => ({ i, asked: 0, called: 0, lines: 0, phrases: 0 });

const callOf = (e: Example) => `${e.tool} ${JSON.stringify(e.args).replace(/":/g, '": ')}`;

const usedBy = (p: Phrase, t: Token) => t.kind !== "mark" && p.from.some((f) => within(t.path, f));

type Shown = { example: Example; lines: Line[]; links: Link[] };
const SHOWN: Shown[] = EXAMPLES.map((example) => {
  const lines = print(example);
  const links = example.phrases.flatMap((p, phrase) => {
    const from = lines.flatMap((l, n) => (l.tokens.some((t) => usedBy(p, t)) ? [n] : []));
    return from.map((line): Link => ({ line, phrase, tone: p.tone ?? "fact" }));
  });
  return { example, lines, links };
});

/** Text that is being typed. The rest already takes its place, so nothing moves. */
function Typed({ text, upto }: { text: string; upto: number }) {
  const typing = upto < text.length;
  return (
    <>
      {text.slice(0, upto)}
      {typing && upto > 0 && <i className={s.caret} />}
      {typing && <span className={s.rest}>{text.slice(upto)}</span>}
    </>
  );
}

/** The pieces of one printed line, with what the phrases use in the colour of their wire. */
function Tokens({ tokens, phrases, short = false }: { tokens: Token[]; phrases: Phrase[]; short?: boolean }) {
  return tokens.map((t, i) => {
    const p = t.kind === "value" ? phrases.find((x) => usedBy(x, t)) : undefined;
    const used = p && cx(s.used, s[p.tone ?? "fact"]);
    // Of a long text only the words that were used.
    const at = p?.quote ? t.text.indexOf(p.quote) : -1;
    if (!p?.quote || at < 0) {
      return (
        <span key={i} className={cx(s[t.kind], used)}>
          {t.text}
        </span>
      );
    }
    return (
      <span key={i} className={s.value}>
        {short ? '"… ' : t.text.slice(0, at)}
        <span className={cx(s.value, used)}>{p.quote}</span>
        {t.text.slice(at + p.quote.length)}
      </span>
    );
  });
}

/** One question with its call, the answer, and the words written from it. All are laid out, so the height never changes. */
function Exchange({ shown: { example, lines, links }, frame, active }: { shown: Shown; frame: Frame; active: boolean }) {
  const call = callOf(example);
  return (
    <div className={cx(s.exchange, active && s.active)} data-example={example.tool}>
      <p className={s.question} data-question>
        <Typed text={example.question} upto={frame.asked} />
      </p>
      <p className={s.call} data-call>
        <span className={s.caption}>Call</span>
        <span className={s.code}>
          <Typed text={call} upto={frame.called} />
        </span>
      </p>
      <div className={s.board}>
        <div className={s.json}>
          <p className={s.caption}>Data that Keepalive returns</p>
          <pre data-json>
            {lines.map((l, n) => (
              <div key={n} className={cx(s.row, n < frame.lines && s.in)} style={{ paddingLeft: `${l.depth * 2 + 2}ch` }}>
                <span data-line={n}>
                  <Tokens tokens={l.tokens} phrases={example.phrases} />
                </span>
              </div>
            ))}
          </pre>
        </div>
        <div className={s.channel} data-channel />
        <div className={s.written}>
          <p className={cx(s.caption, s.wide)}>Answer written from it</p>
          <p className={cx(s.caption, s.narrow)}>Data, and the answer from it</p>
          <ol className={s.phrases}>
            {example.phrases.map((p, n) => (
              <li key={n} className={cx(s.phrase, n < frame.phrases && s.in)}>
                {/* Two phrases in a row can come from the same field: it is shown once. */}
                {example.phrases[n - 1]?.from.join() !== p.from.join() && (
                  <span className={s.source}>
                    {p.from.map((f) => (
                      <span key={f}>
                        <Tokens tokens={lines.flatMap((l) => l.tokens.filter((t) => t.kind !== "mark" && within(t.path, f)))} phrases={[p]} short />
                      </span>
                    ))}
                  </span>
                )}
                <i className={cx(ex.cell, s.port, n < frame.phrases ? CELL[p.tone ?? "fact"] : ex.none)} data-port={n} />
                <span className={s.words}>{p.text}</span>
                {p.aside && <span className={s.aside}>{p.aside}</span>}
              </li>
            ))}
          </ol>
        </div>
        <Wires links={links} shown={active ? frame.phrases : 0} />
      </div>
    </div>
  );
}

function Tool({ name, note, look }: { name: string; note?: string; look: string | undefined }) {
  return (
    <li>
      <i className={cx(ex.cell, look)} aria-hidden="true" />
      <code>{name}</code>
      {note && <span>{note}</span>}
    </li>
  );
}

/** The choice on the Allow page, and the tools it adds. */
function WriteTools() {
  const [write, setWrite] = useState(false);
  return (
    <div className={s.part}>
      <div className={s.partHead}>
        <h3>Write tools</h3>
        <div className={s.tabs} role="group" aria-label="Access chosen on the Allow page">
          {[false, true].map((w) => (
            <button key={String(w)} type="button" aria-pressed={write === w} onClick={() => setWrite(w)}>
              {w ? "Read and write" : "Read only"}
            </button>
          ))}
        </div>
      </div>
      <ul className={cx(s.tools, !write && s.off)}>
        {WRITE_TOOLS.map((name) => (
          <Tool key={name} name={name} look={write ? s.factCell : ex.none} />
        ))}
      </ul>
      <p className={s.note} data-access>
        {write ? "Allowed: at most 20 changes an hour per connection." : "Not allowed while Read only is chosen."}
      </p>
      <p className={s.note}>With write access, answers leave out text written by the monitored site or a deploy.</p>
    </div>
  );
}

function Address() {
  const code = useRef<HTMLElement>(null);
  const [said, setSaid] = useState("");
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(ADDRESS);
      setSaid("Copied the address.");
    } catch {
      if (code.current) getSelection()?.selectAllChildren(code.current);
      setSaid("Copying isn't available here. The address is selected: copy it by hand.");
    }
  };
  return (
    <div>
      <p className={s.caption}>Address of the MCP server</p>
      <div className={s.address}>
        <code ref={code}>{ADDRESS}</code>
        <button type="button" className={cx(controls.btn, controls.primary)} onClick={() => void copy()}>
          Copy address
        </button>
      </div>
      <p className={s.said} role="status">
        {said}
      </p>
    </div>
  );
}

/** Three questions about one outage: the call each one leads to, the data that comes back, and what is written from it. */
export function McpExchange() {
  const ref = useRef<HTMLDivElement>(null);
  const [frame, setFrame] = useState<Frame>(() => whole(0));
  const pick = useRef<(i: number) => void>(() => {});
  const me = useMe();
  const member = me.data != null && !me.data.isGuest;

  const create = useCallback((): ExhibitMotion => {
    const clock = makeClock();
    let cur = 0;
    let auto = true;
    let running = false;

    function play(i: number) {
      clock.clear();
      cur = i;
      const { example, lines } = SHOWN[i]!;
      const call = callOf(example);
      const f = blank(i);
      const show = (change: Partial<Frame>) => setFrame({ ...Object.assign(f, change) });
      const count = (key: "asked" | "called" | "lines" | "phrases", by: number, total: number, ms: number, then: () => void) => {
        show({ [key]: Math.min(total, f[key] + by) });
        if (f[key] < total) clock.after(ms, () => count(key, by, total, ms, then));
        else then();
      };
      show({});
      clock.after(350, () =>
        count("asked", 1, example.question.length, 24, () =>
          clock.after(350, () =>
            count("called", 2, call.length, 24, () =>
              clock.after(450, () =>
                count("lines", 1, lines.length, 38, () =>
                  clock.after(300, () =>
                    count("phrases", 1, example.phrases.length, 560, () => {
                      if (auto) clock.after(6500, () => play((i + 1) % SHOWN.length));
                    }),
                  ),
                ),
              ),
            ),
          ),
        ),
      );
    }

    pick.current = (i) => {
      auto = false;
      cur = i;
      if (running) play(i);
      else setFrame(whole(i));
    };
    return {
      start() {
        running = true;
        auto = true;
        play(cur);
      },
      stop() {
        running = false;
        clock.clear();
      },
      still() {
        running = false;
        clock.clear();
        setFrame(whole(cur));
      },
    };
  }, []);
  useExhibitMotion(ref, create);

  const { example } = SHOWN[frame.i]!;
  // The API answers a connection with write access without the texts of others, so without this summary and version.
  const title = features.mcpWrite ? "Example on a read-only connection: one outage" : "Example: three questions about one outage";
  const calling = frame.called > 0;
  const summary = useMemo(
    () => `Example${features.mcpWrite ? " on a read-only connection" : ""}. Question: ${example.question} Call: ${callOf(example)}. Answer: ${example.phrases.map((p) => p.text).join(" ")}`,
    [example],
  );
  return (
    <>
      <div className={ex.ex}>
        <div className={cx(ex.head, s.head)}>
          <span className={ex.title}>{title}</span>
          <div className={s.tabs} role="group" aria-label="Question">
            {EXAMPLES.map((e, i) => (
              <button key={e.tool} type="button" aria-pressed={i === frame.i} onClick={() => pick.current(i)}>
                {e.tab}
              </button>
            ))}
          </div>
        </div>
        <p className={ex.vh}>{summary}</p>
        <div className={s.stage} aria-hidden="true" ref={ref}>
          {SHOWN.map((x, i) => (
            <Exchange key={x.example.tool} shown={x} frame={i === frame.i ? frame : blank(i)} active={i === frame.i} />
          ))}
        </div>
        <div className={cx(s.access, features.mcpWrite && s.three)}>
          <div className={s.part}>
            <div className={s.partHead}>
              <h3>Read tools</h3>
            </div>
            <ul className={s.tools}>
              {READ_TOOLS.map(([name, note]) => (
                <Tool key={name} name={name} note={note} look={calling && name === example.tool ? s.factCell : s.idle} />
              ))}
            </ul>
          </div>
          {features.mcpWrite && <WriteTools />}
          <div className={s.part}>
            <div className={s.partHead}>
              <h3>Not returned by any tool</h3>
            </div>
            <ul className={cx(s.tools, s.never)}>
              {NEVER.map((name) => (
                <li key={name}>
                  <i className={cx(ex.cell, s.crossed)} aria-hidden="true" />
                  <span>{name}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      </div>
      <div className={s.connect}>
        <Address />
        <div className={s.facts}>
          {features.mcpWrite && (
            <p data-write>
              On the Allow page you also choose between all monitors and some of them. Creating a monitor needs all. Every change is listed in Settings and can be undone there,
              except an acknowledgement. No tool can delete a monitor or touch alert channels, passwords or tokens.
            </p>
          )}
          <p>
            Up to 300 requests per 15 minutes per user. {features.mcpWrite && "You can remove an assistant's access in Settings. "}
            {member ? (
              <RouteLink to="/app/settings">Set it up in Settings</RouteLink>
            ) : (
              <>
                Setup is in Settings and needs an account. <RouteLink to="/register?next=/app/settings">Create an account</RouteLink>
              </>
            )}
          </p>
          {WORKS_WITH.length > 0 && <p data-works-with>Tried with {WORKS_WITH.join(", ")}.</p>}
        </div>
      </div>
    </>
  );
}
