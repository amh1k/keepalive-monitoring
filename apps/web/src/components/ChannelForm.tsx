import { useState, type FormEvent } from "react";
import { ApiError } from "../api/client";
import { useCreateChannel } from "../api/queries";
import type { ChannelType, CreateChannelInput } from "../api/types";
import { cx } from "../landing/motion";
import s from "./app.module.css";

const TYPES: { type: ChannelType; label: string; field: string; placeholder: string }[] = [
  { type: "DISCORD", label: "Discord", field: "Discord webhook URL", placeholder: "https://discord.com/api/webhooks/…" },
  { type: "SLACK", label: "Slack", field: "Slack incoming webhook URL", placeholder: "https://hooks.slack.com/services/…" },
  { type: "EMAIL", label: "Email", field: "Email address", placeholder: "oncall@example.com" },
  { type: "WEBHOOK", label: "Webhook", field: "Webhook URL", placeholder: "https://hooks.example.com/keepalive" },
];

/** The new-channel form. A webhook's signing secret is shown here once, after saving, and never again. */
export function ChannelForm() {
  const create = useCreateChannel();
  const [type, setType] = useState<ChannelType>("DISCORD");
  const [name, setName] = useState("");
  const [target, setTarget] = useState("");
  const [secret, setSecret] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const spec = TYPES.find((t) => t.type === type)!;

  const err = create.error;
  const fieldError = (path: string) => err?.details?.find((d) => d.path.join(".") === path)?.message;
  const targetError =
    err instanceof ApiError && (err.code === "UNOFFICIAL_HOST" || err.code === "UNSAFE_URL" || err.code.endsWith("_URL"))
      ? err.message
      : (fieldError("config.url") ?? fieldError("config.to"));
  const nameError = fieldError("name");
  const otherError = err && !targetError && !nameError ? err.message : null;

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    setSecret(null);
    setCopied(false);
    const input: CreateChannelInput =
      type === "EMAIL" ? { type, name: name.trim(), config: { to: target.trim() } } : { type, name: name.trim(), config: { url: target.trim() } };
    create.mutate(input, { onSuccess: (r) => setSecret(r.signingSecret ?? null) });
  };

  const copy = async () => {
    if (!secret) return;
    try {
      await navigator.clipboard.writeText(secret);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  return (
    <form className={s.exBody} onSubmit={onSubmit} noValidate>
      <div className={s.seg} role="group" aria-label="Type">
        {TYPES.map((t) => (
          <button
            key={t.type}
            type="button"
            aria-pressed={t.type === type}
            onClick={() => {
              setType(t.type);
              create.reset();
            }}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div className={s.field}>
        <label htmlFor="ch-name">Name</label>
        <input id="ch-name" className={s.input} value={name} maxLength={100} onChange={(e) => setName(e.target.value)} />
        {nameError && <span className={s.err}>{nameError}</span>}
      </div>
      <div className={s.field}>
        <label htmlFor="ch-target">{spec.field}</label>
        <input
          id="ch-target"
          className={s.input}
          type={type === "EMAIL" ? "email" : "url"}
          placeholder={spec.placeholder}
          value={target}
          onChange={(e) => setTarget(e.target.value)}
          aria-invalid={targetError ? true : undefined}
          aria-describedby={targetError ? "ch-target-err" : undefined}
        />
        {targetError && (
          <span id="ch-target-err" className={s.err}>
            {targetError}
          </span>
        )}
      </div>
      {type === "EMAIL" && <p className={cx(s.muted, s.mono)} style={{ margin: 0, fontSize: 13 }}>We email a link to confirm the address. Alerts start once it's confirmed.</p>}
      <div>
        <button type="submit" className={cx(s.btn, s.primary)} disabled={create.isPending}>
          {create.isPending ? "Saving…" : "Save channel"}
        </button>
      </div>
      {otherError && (
        <p role="alert" className={s.err} style={{ margin: 0 }}>
          {otherError}
        </p>
      )}
      {secret && (
        <div className={s.secret} role="status">
          <span className={s.kicker} style={{ color: "var(--accent)" }}>
            Signing secret, shown once
          </span>
          <code>{secret}</code>
          <p>
            Every request carries <span className={s.mono}>X-Keepalive-Signature: sha256=HMAC(secret, timestamp + "." + body)</span>.
            Copy it now: it can't be shown again.
          </p>
          <div>
            <button type="button" className={cx(s.btn, s.line, s.sm)} onClick={() => void copy()}>
              {copied ? "Copied" : "Copy secret"}
            </button>
          </div>
        </div>
      )}
    </form>
  );
}
