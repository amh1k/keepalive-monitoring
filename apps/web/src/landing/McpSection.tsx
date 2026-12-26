import { useEffect, useRef, useState, type FocusEvent } from "react";
import { flushSync } from "react-dom";
import { Link } from "react-router";
import { useMe } from "../auth/session";
import { currentPrompt, MCP_URL, offered } from "../components/assistants";
import { useCopy } from "../components/useCopy";
import { features } from "../features";
import page from "../pages/Landing.module.css";
import s from "./McpSection.module.css";
import { cx, useMotion } from "./motion";

/** Cursor isn't named: how its newest version signs in wasn't checked. */
const NAMED: Record<string, string> = {
  "claude-code": "Claude Code", codex: "Codex CLI", vscode: "Visual Studio Code", opencode: "OpenCode", gemini: "Gemini CLI",
};
/** Only those that can connect with what is switched on. */
const worksWith = (): string[] => offered().flatMap((a) => NAMED[a.id] ?? []);

/** When each part appears, in ms. At the end the section is as it is without motion. */
const STEPS = [150, 750, 1800, 2300];
const PRESS_AT = 1300;
const END = 3600;

/** What is shown so far: 0 is nothing, null is everything. It plays once, when the section comes into view. */
function useHandoff() {
  const ref = useRef<HTMLElement>(null);
  const { paused } = useMotion();
  const [step, setStep] = useState<number | null>(null);
  const [press, setPress] = useState(false);
  const played = useRef(false);
  const settle = useRef(() => {});
  useEffect(() => {
    if (paused || played.current || !ref.current || typeof IntersectionObserver !== "function") return;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const end = () => {
      timers.forEach(clearTimeout);
      io.disconnect();
      played.current = true;
      setStep(null);
      setPress(false);
    };
    const io = new IntersectionObserver((entries) => {
      if (timers.length > 0 || !entries.some((e) => e.isIntersecting)) return;
      STEPS.forEach((ms, i) => timers.push(setTimeout(() => setStep(i + 1), ms)));
      timers.push(setTimeout(() => setPress(true), PRESS_AT), setTimeout(end, END));
    }, { threshold: 0.2 });
    settle.current = end;
    setStep(0);
    io.observe(ref.current);
    return () => {
      timers.forEach(clearTimeout);
      io.disconnect();
      settle.current = () => {};
      setStep(null);
      setPress(false);
    };
  }, [paused]);
  return { ref, step, press, settle: () => settle.current() };
}

/** The page that opens in the browser, small. Its real one is pages/Connect.tsx. */
function AllowPage({ press }: { press: boolean }) {
  const write = features.mcpWrite;
  return (
    <div className={s.browser}>
      <p className={s.small}>Your assistant opens this page in your browser.{write && " Read only is selected first."}</p>
      <div aria-hidden="true">
        <p className={s.title}>Allow this app to {write ? "use" : "read"} your account?</p>
        <p className={s.host}>claude.ai</p>
        <p className={s.small}>calls itself Claude Code</p>
        {write && (
          <div className={s.access}>
            <span>
              <i />
              Read only
            </span>
            <span>
              <i className={s.on} />
              Read and write
            </span>
          </div>
        )}
        <div className={s.answers}>
          <span className={cx(s.yes, press && s.press)}>{write ? "Allow reading and changes" : "Allow"}</span>
          <span>Deny</span>
        </div>
      </div>
    </div>
  );
}

/** Copy one prompt, and the assistant connects itself. Render it only while features.mcp is on. */
export function McpSection() {
  const write = features.mcpWrite;
  const prompt = currentPrompt();
  const cut = prompt.indexOf("\n\n");
  const { ref, step, press, settle } = useHandoff();
  const me = useMe();
  const member = me.data != null && !me.data.isGuest;
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  const text = useRef<HTMLPreElement>(null);
  const slip = useRef<HTMLDivElement>(null);
  const address = useRef<HTMLElement>(null);
  const forPrompt = useCopy();
  const forAddress = useCopy();

  const copyPrompt = async () => {
    const copied = await forPrompt.copy("setup prompt", prompt, null);
    settle();
    // To copy it by hand, all of it has to be on the page and selected.
    flushSync(() => {
      setFailed(!copied);
      if (!copied) setOpen(true);
    });
    const el = text.current;
    if (copied || !el) return;
    el.focus({ preventScroll: true });
    getSelection()?.selectAllChildren(el);
    // Its top, where it says what to do: the prompt is taller than a phone.
    slip.current?.scrollIntoView?.({ block: "start" });
  };
  const shown = (at: number) => cx(s.part, step !== null && step < at && s.wait);

  return (
    <section className={cx(page.sec, s.mcp)} id="mcp" ref={ref} aria-labelledby="mcp-h">
      <div className={cx(page.wrap, s.grid)}>
        <div>
          <h2 id="mcp-h" className={s.head}>
            <b>MCP</b> <span>server for your uptime monitors</span>
          </h2>
          <p className={s.lede}>
            Your coding assistant can read your Keepalive monitors, incidents and deploys{write && ", and change monitors if you allow it"}.
          </p>

          <button type="button" className={s.copy} aria-describedby="mcp-account" onClick={() => void copyPrompt()}>
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <path d="M7 7V2h11v11h-5M2 7h11v11H2z" />
            </svg>
            Copy prompt
          </button>
          <p className={s.next} role="status">
            {forPrompt.said}
            {!failed && (forPrompt.said ? " Now paste it into your assistant." : "Then paste it into your assistant.")}
          </p>
          <p className={s.small} id="mcp-account">
            {member ? (
              <>
                The apps you connected are in <Link to="/app/settings">Settings</Link>.
              </>
            ) : (
              <>
                <b>You need an account first.</b> <Link to="/register?next=/app/settings">Create an account</Link>. A guest account can't connect. Some assistants wait only 5 minutes for the sign-in.
              </>
            )}
          </p>

          <div className={s.works}>
            <p className={s.small} id="mcp-works">
              Works with
            </p>
            <ul aria-labelledby="mcp-works">
              {worksWith().map((name) => (
                <li key={name}>{name}</li>
              ))}
            </ul>
          </div>

          <div className={s.address}>
            <span className={s.small}>Server address</span>
            <code ref={address}>{MCP_URL}</code>
            <button type="button" className={s.link} onClick={() => void forAddress.copy("address", MCP_URL, address.current)}>
              Copy address
            </button>
            <span role="status" className={s.small}>
              {forAddress.said}
            </span>
          </div>
        </div>

        <div className={s.flow}>
          <div ref={slip} className={cx(s.slip, failed && s.byHand, shown(1))} onFocus={(e: FocusEvent) => e.target.matches(":focus-visible") && settle()}>
            {failed && <p className={s.failed}>Copying isn't available here. The whole prompt is selected: copy it by hand.</p>}
            <h3>The prompt you copy</h3>
            <pre id="mcp-prompt" ref={text} tabIndex={-1}>
              {prompt.slice(0, cut)}
              <span hidden={!open}>{prompt.slice(cut)}</span>
            </pre>
            <button type="button" className={s.link} aria-expanded={open} aria-controls="mcp-prompt" onClick={() => (setOpen(!open), setFailed(false))}>
              {open ? "Show less" : "Show the whole prompt"}
            </button>
          </div>
          <div className={shown(2)}>
            <AllowPage press={press} />
          </div>
          <p className={cx(s.connected, shown(3))}>
            <i aria-hidden="true" />
            Connected
          </p>
          <div className={cx(s.talk, shown(4))}>
            <p className={s.ask}>{write ? "Check https://shop.example.com every minute." : "Is anything down?"}</p>
            <p>
              {write
                ? "I created the monitor. Frankfurt, Virginia and Singapore now check it every minute."
                : "Yes. Shop checkout is down since 14:06 UTC. Frankfurt and Virginia fail, Singapore passes."}
            </p>
          </div>
          {write && (
            <p className={s.small}>
              At most 20 changes an hour per connection. You can undo changes in Settings. Acknowledging an incident can't be undone.
            </p>
          )}
        </div>
      </div>
    </section>
  );
}
