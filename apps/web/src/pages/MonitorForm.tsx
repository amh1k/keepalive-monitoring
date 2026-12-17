import { useEffect, useId, useState } from "react";
import { useForm, type FieldPath } from "react-hook-form";
import { Link, useLocation, useNavigate, useParams } from "react-router";
import { ApiError } from "../api/client";
import { useCreateMonitor, useMonitor, useRegions, useUpdateMonitor } from "../api/queries";
import type { CreateMonitorInput, MonitorDetail, StatusRange } from "../api/types";
import { useMe } from "../auth/session";
import styles from "./MonitorForm.module.css";

export const INTERVALS_S = [30, 60, 120, 300, 600, 1800, 3600];
export const GUEST_MIN_INTERVAL_S = 60;

type Values = {
  name: string;
  target: string;
  type: "HTTP" | "KEYWORD";
  keyword: string;
  keywordMode: "CONTAINS" | "NOT_CONTAINS";
  intervalS: string;
  regions: string[];
  method: "GET" | "HEAD" | "POST";
  expectStatus: string;
  timeoutMs: string;
  headers: string;
  body: string;
  followRedirects: boolean;
  maxLatencyMs: string;
  quorum: string;
};

const FIELDS = new Set<string>([
  "name", "target", "type", "keyword", "keywordMode", "intervalS", "regions", "method", "expectStatus",
  "timeoutMs", "headers", "body", "followRedirects", "maxLatencyMs", "quorum",
]);

const DEFAULTS: Values = {
  name: "",
  target: "",
  type: "HTTP",
  keyword: "",
  keywordMode: "CONTAINS",
  intervalS: "60",
  regions: [],
  method: "GET",
  expectStatus: "200-399",
  timeoutMs: "10000",
  headers: "",
  body: "",
  followRedirects: false,
  maxLatencyMs: "",
  quorum: "",
};

const formatInterval = (s: number) => (s < 60 ? `${s} s` : s < 3600 ? `${s / 60} min` : `${s / 3600} h`);

function valuesFrom(m: MonitorDetail): Values {
  return {
    name: m.name,
    target: m.target,
    type: m.type,
    keyword: m.keyword ?? "",
    keywordMode: m.keywordMode ?? "CONTAINS",
    intervalS: String(m.intervalS),
    regions: m.regions,
    method: m.method,
    expectStatus: (m.expectStatus ?? [[200, 399]]).map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(", "),
    timeoutMs: String(m.timeoutMs),
    headers: "",
    body: m.body ?? "",
    followRedirects: m.followRedirects,
    maxLatencyMs: m.maxLatencyMs == null ? "" : String(m.maxLatencyMs),
    quorum: m.quorum == null ? "" : String(m.quorum),
  };
}

function parseStatus(s: string): StatusRange[] | null {
  const out: StatusRange[] = [];
  for (const part of s.split(",").map((p) => p.trim()).filter(Boolean)) {
    const m = /^(\d{3})(?:\s*-\s*(\d{3}))?$/.exec(part);
    if (!m) return null;
    out.push([Number(m[1]), Number(m[2] ?? m[1])]);
  }
  return out.length ? out : null;
}

function parseHeaders(s: string): Record<string, string> | null {
  const out: Record<string, string> = {};
  for (const line of s.split("\n").map((l) => l.trim()).filter(Boolean)) {
    const i = line.indexOf(":");
    if (i <= 0) return null;
    out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

const optInt = (s: string) => (s.trim() === "" ? null : Number(s));

/** Create at /app/monitors/new; edit at /app/monitors/:id/edit. */
export function MonitorForm() {
  const { id } = useParams();
  return id ? <EditMonitor id={id} /> : <MonitorFields mode="create" />;
}

function EditMonitor({ id }: { id: string }) {
  const monitor = useMonitor(id);
  if (monitor.isPending) return <p role="status">Loading…</p>;
  if (monitor.isError) {
    return (
      <p role="alert">
        The monitor could not be loaded. <Link to="/app">Back to the dashboard</Link>
      </p>
    );
  }
  return <MonitorFields mode="edit" monitor={monitor.data} />;
}

type FieldsProps = { mode: "create" } | { mode: "edit"; monitor: MonitorDetail };

function MonitorFields(props: FieldsProps) {
  const uid = useId();
  const navigate = useNavigate();
  const me = useMe();
  const regions = useRegions();
  const create = useCreateMonitor();
  const editing = props.mode === "edit" ? props.monitor : null;
  const update = useUpdateMonitor(editing?.id ?? "");
  const [replaceHeaders, setReplaceHeaders] = useState(editing === null);
  // The landing page's "Check from 3 regions" passes the URL it was given.
  const prefill: unknown = useLocation().state;
  const target =
    prefill && typeof prefill === "object" && "target" in prefill && typeof prefill.target === "string"
      ? prefill.target
      : "";

  const { register, handleSubmit, formState, setError, watch, setValue, getValues } = useForm<Values>({
    defaultValues: editing ? valuesFrom(editing) : { ...DEFAULTS, target },
  });
  const { errors, isSubmitting } = formState;

  // A new monitor runs in every enabled region unless the user unticks some.
  useEffect(() => {
    if (!editing && regions.data && getValues("regions").length === 0) {
      setValue("regions", regions.data.map((r) => r.code));
    }
  }, [editing, regions.data, getValues, setValue]);

  const isGuest = me.data?.isGuest ?? false;
  const intervals = INTERVALS_S.filter((s) => !isGuest || s >= GUEST_MIN_INTERVAL_S);
  const type = watch("type");
  const method = watch("method");

  const submit = handleSubmit(async (v) => {
    const expectStatus = parseStatus(v.expectStatus);
    if (!expectStatus) return setError("expectStatus", { message: "Use codes or ranges, e.g. 200-299, 301" });
    const headers = replaceHeaders ? parseHeaders(v.headers) : {};
    if (!headers) return setError("headers", { message: "One header per line, as Name: value" });
    if (v.regions.length === 0) return setError("regions", { message: "Pick at least one region" });

    const input: CreateMonitorInput = {
      type: v.type,
      name: v.name.trim() || defaultName(v.target),
      target: v.target.trim(),
      method: v.method,
      body: v.method === "POST" && v.body !== "" ? v.body : null,
      expectStatus,
      keyword: v.type === "KEYWORD" ? v.keyword : null,
      keywordMode: v.type === "KEYWORD" ? v.keywordMode : null,
      timeoutMs: Number(v.timeoutMs),
      intervalS: Number(v.intervalS),
      regions: v.regions,
      quorum: optInt(v.quorum),
      followRedirects: v.followRedirects,
      maxLatencyMs: optInt(v.maxLatencyMs),
    };
    // Headers are write-only: on edit they are sent only when the user replaces them.
    if (replaceHeaders) input.headers = headers;

    try {
      if (editing) {
        const { type: _type, ...patch } = input;
        void _type;
        await update.mutateAsync(patch);
        void navigate(`/app/monitors/${editing.id}`);
      } else {
        const m = await create.mutateAsync(input);
        void navigate(`/app/monitors/${m.id}`);
      }
    } catch (e) {
      applyApiError(e);
    }
  });

  function applyApiError(e: unknown) {
    if (!(e instanceof ApiError)) {
      setError("root", { message: "Something went wrong. Please try again." });
      return;
    }
    if (e.code === "UNSAFE_TARGET" || e.code === "TARGET_DENIED") {
      setError("target", { message: e.message });
      return;
    }
    if (e.code === "VALIDATION_FAILED" && e.details?.length) {
      let placed = false;
      for (const d of e.details) {
        const field = String(d.path[0] ?? "");
        if (FIELDS.has(field)) {
          setError(field as FieldPath<Values>, { message: d.message });
          placed = true;
        }
      }
      if (placed) return;
    }
    setError("root", { message: e.message });
  }

  const err = (field: keyof Values) => {
    const e = errors[field];
    return e?.message ? (
      <span className={styles.fieldError} id={`${uid}-${field}-error`} data-testid={`error-${field}`}>
        {String(e.message)}
      </span>
    ) : null;
  };
  const described = (field: keyof Values) =>
    errors[field] ? { "aria-invalid": true, "aria-describedby": `${uid}-${field}-error` } : {};

  return (
    <section className={styles.page}>
      <h1>{editing ? `Edit ${editing.name}` : "Add a monitor"}</h1>
      <form className={styles.form} onSubmit={submit} noValidate>
        {errors.root?.message && (
          <p className={styles.formError} role="alert" data-testid="form-error">
            {errors.root.message}
          </p>
        )}

        <div className={styles.field}>
          <label htmlFor={`${uid}-name`}>Name</label>
          <input id={`${uid}-name`} {...described("name")} placeholder="Defaults to the URL's host" {...register("name", { maxLength: { value: 100, message: "At most 100 characters" } })} />
          {err("name")}
        </div>

        <div className={styles.field}>
          <label htmlFor={`${uid}-target`}>URL</label>
          <input
            id={`${uid}-target`}
            type="url"
            inputMode="url"
            placeholder="https://example.com/health"
            {...described("target")}
            {...register("target", {
              required: "Enter the URL to check",
              pattern: { value: /^https?:\/\/\S+$/i, message: "Use an http:// or https:// URL" },
            })}
          />
          {err("target")}
        </div>

        <div className={styles.row}>
          <div className={styles.field}>
            <label htmlFor={`${uid}-type`}>Type</label>
            <select id={`${uid}-type`} disabled={editing !== null} {...register("type")}>
              <option value="HTTP">HTTP status</option>
              <option value="KEYWORD">Keyword</option>
            </select>
          </div>
          <div className={styles.field}>
            <label htmlFor={`${uid}-interval`}>Interval</label>
            <select id={`${uid}-interval`} {...described("intervalS")} {...register("intervalS")}>
              {intervals.map((s) => (
                <option key={s} value={String(s)}>
                  Every {formatInterval(s)}
                </option>
              ))}
            </select>
            {err("intervalS")}
          </div>
        </div>

        {type === "KEYWORD" && (
          <div className={styles.row}>
            <div className={styles.field}>
              <label htmlFor={`${uid}-keyword`}>Keyword</label>
              <input id={`${uid}-keyword`} {...described("keyword")} {...register("keyword", { required: "Enter the keyword" })} />
              {err("keyword")}
            </div>
            <div className={styles.field}>
              <label htmlFor={`${uid}-keywordMode`}>The page must</label>
              <select id={`${uid}-keywordMode`} {...register("keywordMode")}>
                <option value="CONTAINS">contain it</option>
                <option value="NOT_CONTAINS">not contain it</option>
              </select>
            </div>
          </div>
        )}

        <fieldset className={styles.regions} {...described("regions")}>
          <legend>Regions</legend>
          {(regions.data ?? []).map((r) => (
            <label key={r.code} className={styles.check}>
              <input type="checkbox" value={r.code} {...register("regions")} /> {r.displayName}{" "}
              <span className={styles.code}>{r.code}</span>
            </label>
          ))}
          {regions.isPending && <span className={styles.muted}>Loading regions…</span>}
          {err("regions")}
        </fieldset>

        <details className={styles.advanced}>
          <summary>Advanced</summary>
          <div className={styles.advancedBody}>
            <div className={styles.row}>
              <div className={styles.field}>
                <label htmlFor={`${uid}-method`}>Method</label>
                <select id={`${uid}-method`} {...register("method")}>
                  <option value="GET">GET</option>
                  <option value="HEAD">HEAD</option>
                  <option value="POST">POST</option>
                </select>
                {err("method")}
              </div>
              <div className={styles.field}>
                <label htmlFor={`${uid}-expect`}>Expected status</label>
                <input id={`${uid}-expect`} {...described("expectStatus")} {...register("expectStatus")} />
                {err("expectStatus")}
              </div>
            </div>
            <div className={styles.row}>
              <div className={styles.field}>
                <label htmlFor={`${uid}-timeout`}>Timeout (ms)</label>
                <input id={`${uid}-timeout`} type="number" min={1000} max={30000} step={500} {...described("timeoutMs")} {...register("timeoutMs")} />
                {err("timeoutMs")}
              </div>
              <div className={styles.field}>
                <label htmlFor={`${uid}-maxlat`}>Max latency (ms)</label>
                <input id={`${uid}-maxlat`} type="number" min={1} placeholder="No limit" {...described("maxLatencyMs")} {...register("maxLatencyMs")} />
                {err("maxLatencyMs")}
              </div>
              <div className={styles.field}>
                <label htmlFor={`${uid}-quorum`}>Quorum</label>
                <input id={`${uid}-quorum`} type="number" min={1} placeholder="Majority" {...described("quorum")} {...register("quorum")} />
                {err("quorum")}
              </div>
            </div>
            <div className={styles.field}>
              {editing && !replaceHeaders ? <span>Headers</span> : <label htmlFor={`${uid}-headers`}>Headers</label>}
              {editing && !replaceHeaders ? (
                <div className={styles.headerNames}>
                  <span>
                    {editing.headerNames.length ? editing.headerNames.join(", ") : "None"}
                    <span className={styles.muted}> (values are never shown)</span>
                  </span>
                  <button type="button" onClick={() => setReplaceHeaders(true)}>
                    Replace headers
                  </button>
                </div>
              ) : (
                <textarea
                  id={`${uid}-headers`}
                  rows={3}
                  placeholder={"Authorization: Bearer …\nX-Env: production"}
                  {...described("headers")}
                  {...register("headers")}
                />
              )}
              {err("headers")}
            </div>
            {method === "POST" && (
              <div className={styles.field}>
                <label htmlFor={`${uid}-body`}>Body</label>
                <textarea id={`${uid}-body`} rows={3} {...described("body")} {...register("body")} />
                {err("body")}
              </div>
            )}
            <label className={styles.check}>
              <input type="checkbox" {...register("followRedirects")} /> Follow redirects
            </label>
          </div>
        </details>

        <div className={styles.buttons}>
          <button className={styles.submit} type="submit" disabled={isSubmitting}>
            {isSubmitting ? "Saving…" : editing ? "Save changes" : "Create monitor"}
          </button>
          <Link to={editing ? `/app/monitors/${editing.id}` : "/app"}>Cancel</Link>
        </div>
      </form>
    </section>
  );
}

export default MonitorForm;

// "Try it" asks only for a URL (spec 5.3), so an empty name falls back to the target's host.
function defaultName(target: string): string {
  try {
    return new URL(target.trim()).hostname || target.trim().slice(0, 100);
  } catch {
    return target.trim().slice(0, 100);
  }
}
