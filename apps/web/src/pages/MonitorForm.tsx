import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useForm, type FieldPath } from "react-hook-form";
import { Link, useNavigate, useParams } from "react-router";
import { ApiError } from "../api/client";
import { useCreateCron, useCreateMonitor, useMonitor, useRegions, useUpdateMonitor } from "../api/queries";
import type { CreateHttpInput, CreatePortInput, CronSchedule, MonitorDetail, MonitorType, StatusRange, UpdateMonitorInput } from "../api/types";
import { usePageTitle } from "../app/usePageTitle";
import { useMe } from "../auth/session";
import s from "../components/app.module.css";
import { amount, browserZone, cleanCron, cronProblem, every, GRACES_S, PERIODS_S, sundayAs7, timeZones } from "../components/cron";
import { hostOf, isPortType, PORT_TYPES } from "../components/hostPort";
import { LoadError, Loading } from "../components/LoadState";
import { features } from "../features";
import ex from "../landing/exhibit.module.css";
import { cx } from "../landing/motion";
import { useCityName } from "../components/regions";
import styles from "./MonitorForm.module.css";

export const INTERVALS_S = [30, 60, 120, 300, 600, 1800, 3600];
export const GUEST_MIN_INTERVAL_S = 60;

type Values = {
  name: string;
  target: string;
  type: MonitorType;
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
  tlsWarnDays: string;
  quorum: string;
  scheduleKind: "PERIOD" | "CRON";
  periodS: string;
  cronExpr: string;
  timezone: string;
  graceS: string;
  services: string;
};

const FIELDS = new Set<string>([
  "name", "target", "type", "keyword", "keywordMode", "intervalS", "regions", "method", "expectStatus",
  "timeoutMs", "headers", "body", "followRedirects", "maxLatencyMs", "tlsWarnDays", "quorum", "periodS", "cronExpr", "timezone", "graceS", "services",
]);

/** The API's refusals that are about the target, and those about the type. */
const TARGET_CODES = new Set(["UNSAFE_TARGET", "TARGET_DENIED", "PORT_NOT_ALLOWED", "TARGET_DAILY_LIMIT", "TRY_LATER"]);
const TYPE_CODES = new Set(["TYPE_NOT_AVAILABLE", "GUEST_NOT_ALLOWED"]);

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
  tlsWarnDays: "14",
  quorum: "",
  scheduleKind: "PERIOD",
  periodS: "86400",
  cronExpr: "",
  timezone: "UTC",
  graceS: "300",
  services: "",
};

/** As the API checks them. */
const MAX_SERVICES = 5;
const SERVICE = /^[A-Za-z0-9._-]{1,64}$/;
const parseServices = (s: string) => [...new Set(s.split(/[,\n]/).map((x) => x.trim()).filter(Boolean))];
function checkServices(s: string): true | string {
  const names = parseServices(s);
  const bad = names.find((n) => !SERVICE.test(n));
  if (bad !== undefined) return `"${bad.slice(0, 80)}" can't be a service name. Use letters, digits, dots, hyphens and underscores, at most 64.`;
  return names.length <= MAX_SERVICES || `At most ${MAX_SERVICES} services. You entered ${names.length}.`;
}

/** The choices, and the stored value when it isn't one of them, so saving doesn't change it. */
const withStored = (list: number[], stored: number | null | undefined) =>
  stored == null || list.includes(stored) ? list : [...list, stored].sort((a, b) => a - b);
const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

const formatInterval = (s: number) => (s < 60 ? `${s} s` : s < 3600 ? `${s / 60} min` : `${s / 3600} h`);

function valuesFrom(m: MonitorDetail): Values {
  return {
    name: m.name,
    target: m.target ?? "",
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
    tlsWarnDays: String(m.tlsWarnDays ?? DEFAULTS.tlsWarnDays),
    quorum: m.quorum == null ? "" : String(m.quorum),
    scheduleKind: m.heartbeat?.cronExpr != null ? "CRON" : "PERIOD",
    periodS: String(m.heartbeat?.periodS ?? DEFAULTS.periodS),
    cronExpr: m.heartbeat?.cronExpr ?? "",
    // The zone of a period means nothing, so an expression starts with the browser's.
    timezone: m.heartbeat?.cronExpr != null ? m.heartbeat.timezone : browserZone(),
    graceS: String(m.heartbeat?.graceS ?? DEFAULTS.graceS),
    services: (m.services ?? []).join(", "),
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

const range = (min: number, max: number) => {
  const message = `Use ${min} to ${max}`;
  return { min: { value: min, message }, max: { value: max, message } };
};

const scheduleOf = (v: Pick<Values, "scheduleKind" | "periodS" | "cronExpr" | "timezone">): CronSchedule =>
  v.scheduleKind === "CRON" ? { cronExpr: cleanCron(v.cronExpr), timezone: v.timezone } : { periodS: Number(v.periodS) };

/** Whether two values of a setting mean the same. Lists (cities, status ranges) have no order. */
const same = (a: unknown, b: unknown) => {
  const plain = (x: unknown) => JSON.stringify(Array.isArray(x) ? x.map((y) => JSON.stringify(y)).sort() : x);
  return plain(a) === plain(b);
};

const optInt = (s: string) => (s.trim() === "" ? null : Number(s));

/** Create at /app/monitors/new; edit at /app/monitors/:id/edit. */
export function MonitorForm() {
  const { id } = useParams();
  return id ? <EditMonitor id={id} /> : <NewMonitor />;
}

function NewMonitor() {
  usePageTitle("Add a monitor");
  return <MonitorFields mode="create" />;
}

function EditMonitor({ id }: { id: string }) {
  const monitor = useMonitor(id);
  usePageTitle(monitor.data ? `Edit ${monitor.data.name}` : "Edit monitor");
  // Data first: a failed background refresh must not take away a half-edited form.
  if (monitor.data) return <MonitorFields mode="edit" monitor={monitor.data} />;
  if (monitor.isError) {
    if (monitor.error instanceof ApiError && monitor.error.status === 404) {
      return (
        <p role="alert">
          This monitor does not exist. <Link to="/app">Back to the dashboard</Link>
        </p>
      );
    }
    return <LoadError what="The monitor" onRetry={() => void monitor.refetch()} />;
  }
  return <Loading rows={4} />;
}

type FieldsProps = { mode: "create" } | { mode: "edit"; monitor: MonitorDetail };

function MonitorFields(props: FieldsProps) {
  const uid = useId();
  const navigate = useNavigate();
  const me = useMe();
  const regions = useRegions();
  const city = useCityName();
  const create = useCreateMonitor();
  const createCron = useCreateCron();
  const editing = props.mode === "edit" ? props.monitor : null;
  const update = useUpdateMonitor(editing?.id ?? "");
  const [replaceHeaders, setReplaceHeaders] = useState(editing === null);

  const { register, handleSubmit, formState, setError, clearErrors, watch, setValue, getValues } = useForm<Values>({
    defaultValues: editing ? valuesFrom(editing) : { ...DEFAULTS, timezone: browserZone() },
    shouldFocusError: false, // the effect below does it, for the API's errors too
  });
  const { errors, isSubmitting } = formState;
  const title = editing ? `Edit ${editing.name}` : "Add a monitor";

  // A rejected form moves the focus to the first bad field on the page, or to the message above the form.
  const form = useRef<HTMLFormElement>(null);
  const [rejections, setRejections] = useState(0);
  const rejected = () => setRejections((n) => n + 1);
  useEffect(() => {
    if (rejections === 0) return;
    const bad = form.current?.querySelector<HTMLElement>('[aria-invalid="true"], [data-testid="form-error"]');
    if (!bad) return;
    const closed = bad.closest("details");
    if (closed) closed.open = true;
    const target = bad.matches("fieldset") ? bad.querySelector<HTMLElement>("input, button") : bad;
    target?.focus();
  }, [rejections]);

  // A new monitor runs in every enabled region unless the user unticks some.
  useEffect(() => {
    if (!editing && regions.data && getValues("regions").length === 0) {
      setValue("regions", regions.data.map((r) => r.code));
    }
  }, [editing, regions.data, getValues, setValue]);

  const isGuest = me.data?.isGuest ?? false;
  const isMember = me.data != null && !me.data.isGuest;
  const intervals = INTERVALS_S.filter((s) => !isGuest || s >= GUEST_MIN_INTERVAL_S);
  const type = watch("type");
  const cron = type === "HEARTBEAT";
  const port = isPortType(type);
  const stored = editing?.heartbeat;
  const byExpression = watch("scheduleKind") === "CRON";
  const cronExpr = watch("cronExpr");
  const [zones] = useState(() => timeZones(browserZone(), ...(stored?.cronExpr != null ? [stored.timezone] : [])));
  const method = watch("method");
  const address = watch("target");
  const followRedirects = watch("followRedirects");
  const hasCertificate = (t: MonitorType, target: string) =>
    features.certificates && (t === "TLS" || (t !== "TCP" && /^\s*https:/i.test(target)));
  const finalCertificateOnly = followRedirects && !port && hasCertificate(type, address);
  // An API that doesn't send a monitor's services can't change them either.
  const hasServices = features.deploys && (editing === null || editing.services !== undefined);
  /** Sent only when the user changed them. Left out, the API keeps what is set. */
  const servicesPatch = (v: Values): { services?: string[] } => {
    const services = parseServices(v.services);
    // What the form began with, not the newest stored list: a change made elsewhere meanwhile isn't undone.
    const before = parseServices(String(formState.defaultValues?.services ?? ""));
    return hasServices && !same(services, before) ? { services } : {};
  };
  // Settings the API refused. They are sent the next time even when they look unchanged: the refusal can be about a
  // value that changed elsewhere, such as more agreeing cities than are left.
  const refused = useRef(new Set<string>());
  const startTls = type === "TLS" ? /:(587|143)\s*$/.exec(address)?.[1] : undefined;

  const submit = handleSubmit(async (v) => {
    const reject = (name: FieldPath<Values>, message: string) => {
      setError(name, { message });
      rejected();
    };
    if (v.type === "HEARTBEAT") return submitCron(v);
    // A port has no HTTP fields: what was typed there for another type is not looked at.
    const http = !isPortType(v.type);
    const expectStatus = http ? parseStatus(v.expectStatus) : [];
    if (!expectStatus) return reject("expectStatus", "Use codes or ranges, e.g. 200-299, 301");
    const headers = http && replaceHeaders ? parseHeaders(v.headers) : {};
    if (!headers) return reject("headers", "One header per line, as Name: value");
    const cities = v.regions.length;
    if (cities === 0) return reject("regions", "Pick at least one city");
    const quorum = optInt(v.quorum);
    if (quorum !== null && quorum > cities) {
      return reject("quorum", `You picked ${cities} ${cities === 1 ? "city" : "cities"}, so at most ${cities} can agree`);
    }

    // Headers are write-only: on edit they are sent only when the user replaces them.
    const sent = http && replaceHeaders ? { headers } : {};
    const certificate = hasCertificate(v.type, v.target);
    if (!editing) return save(() => create.mutateAsync({ ...inputOf(v, certificate), ...sent, ...servicesPatch(v) }));
    const before = inputOf(formState.defaultValues as Values, certificate);
    const { type: _type, ...now } = inputOf(v, certificate);
    void _type;
    const changed = Object.entries(now).filter(([key, value]) => !same(value, before[key as keyof typeof before]) || refused.current.has(key));
    const patch: Partial<CreateHttpInput> = { ...Object.fromEntries(changed), ...sent };
    // New headers or a new body are for the address the form shows. An app may have set another one meanwhile.
    if ((patch.headers && Object.keys(patch.headers).length > 0) || patch.body) patch.target = v.target.trim();
    return saveChanges({ ...(patch as UpdateMonitorInput), ...servicesPatch(v) });
  }, rejected);

  /** The checked fields as the API takes them, without the headers and services. */
  function inputOf(v: Values, certificate: boolean): CreateHttpInput | CreatePortInput {
    const shared = {
      name: v.name.trim() || defaultName(v.type, v.target),
      target: v.target.trim(),
      timeoutMs: Number(v.timeoutMs),
      intervalS: Number(v.intervalS),
      regions: v.regions,
      quorum: optInt(v.quorum),
      // Left out while the field is hidden: the API then keeps what is set.
      ...(certificate && { tlsWarnDays: Number(v.tlsWarnDays) }),
    };
    if (isPortType(v.type)) return { type: v.type, ...shared };
    return {
      type: v.type as CreateHttpInput["type"],
      ...shared,
      method: v.method,
      body: v.method === "POST" && v.body !== "" ? v.body : null,
      expectStatus: parseStatus(v.expectStatus) ?? [],
      keyword: v.type === "KEYWORD" ? v.keyword : null,
      keywordMode: v.type === "KEYWORD" ? v.keywordMode : null,
      followRedirects: v.followRedirects,
      maxLatencyMs: optInt(v.maxLatencyMs),
    };
  }

  /**
   * Sends only what the user changed. An app or another tab may have changed the rest since this form was opened, and
   * sending that would write the old values back.
   */
  function saveChanges(patch: UpdateMonitorInput) {
    if (Object.keys(patch).length === 0) return void navigate(`/app/monitors/${editing!.id}`);
    return save(() => update.mutateAsync(patch));
  }

  async function save(send: () => Promise<MonitorDetail>) {
    try {
      const m = await send();
      void navigate(`/app/monitors/${editing?.id ?? m.id}`);
    } catch (e) {
      applyApiError(e);
      rejected();
    }
  }

  /** A cron job has nothing to check, so only its name and schedule are sent. */
  async function submitCron(v: Values) {
    const name = v.name.trim();
    const graceS = Number(v.graceS);
    const schedule = scheduleOf(v);
    if (!editing) return save(() => createCron.mutateAsync({ type: "HEARTBEAT", name, ...schedule, graceS, ...servicesPatch(v) }));
    // A new schedule or waiting time also starts the count again.
    const before = formState.defaultValues as Values;
    return saveChanges({
      ...(name !== before.name.trim() && { name }),
      ...(!same(schedule, scheduleOf(before)) && schedule),
      ...(v.graceS !== before.graceS && { graceS }),
      ...servicesPatch(v),
    });
  }

  function applyApiError(e: unknown) {
    if (!(e instanceof ApiError)) {
      setError("root", { message: "Something went wrong. Please try again." });
      return;
    }
    if (TARGET_CODES.has(e.code)) {
      setError("target", { message: e.message });
      return;
    }
    if (TYPE_CODES.has(e.code)) {
      // An existing monitor keeps its type, and only a new target is refused.
      setError(editing ? "target" : "type", { message: e.message });
      return;
    }
    if (e.code === "VALIDATION_FAILED" && e.details?.length) {
      let placed = false;
      for (const d of e.details) {
        const field = String(d.path[0] ?? "");
        refused.current.add(field);
        if (FIELDS.has(field)) {
          setError(field as FieldPath<Values>, { message: d.message });
          placed = true;
        }
      }
      if (placed) return;
    }
    setError("root", { message: e.message });
  }

  /** One field's id, its one line of help and its error, as the attributes that tie them together. */
  const field = (name: keyof Values, help = false) => {
    const by = [help && `${uid}-${name}-help`, errors[name] && `${uid}-${name}-error`].filter(Boolean).join(" ");
    return {
      id: `${uid}-${name}`,
      ...(errors[name] && { "aria-invalid": true }),
      ...(by && { "aria-describedby": by }),
    };
  };
  const help = (name: keyof Values, text: ReactNode) => (
    <span className={styles.help} id={`${uid}-${name}-help`}>
      {text}
    </span>
  );
  const err = (name: keyof Values) => {
    const e = errors[name];
    return e?.message ? (
      <span className={styles.fieldError} id={`${uid}-${name}-error`} data-testid={`error-${name}`}>
        {String(e.message)}
      </span>
    ) : null;
  };

  return (
    <section className={s.screen}>
      <div className={s.screenTitle}>
        <h1>{title}</h1>
      </div>
      <form ref={form} className={cx(ex.ex, styles.form)} onSubmit={submit} noValidate>
        {errors.root?.message && (
          <p className={styles.formError} role="alert" tabIndex={-1} data-testid="form-error">
            {errors.root.message}
          </p>
        )}

        {!cron && (
          <div className={s.field}>
            <label htmlFor={`${uid}-target`}>{port ? "Host and port" : "URL"}</label>
            <input
              className={s.input}
              type={port ? "text" : "url"}
              inputMode="url"
              {...(port && { autoCapitalize: "none", autoCorrect: "off", spellCheck: false })}
              placeholder={type === "TCP" ? "db.example.com:5432" : type === "TLS" ? "mail.example.com:993" : "https://example.com/health"}
              {...field("target", port)}
              {...register("target", {
                required: port ? "Enter the host and port to check" : "Enter the URL to check",
                // Everything else about a host and port is the API's to decide.
                validate: (v, all) =>
                  isPortType(all.type)
                    ? v.trim() !== "" || "Enter the host and port to check"
                    : /^https?:\/\/\S+$/i.test(v) || "Use an http:// or https:// URL",
              })}
            />
            {type === "TCP" &&
              help(
                "target",
                "Up when a connection opens in time. Nothing is sent, so a database may log an incomplete startup packet for every check. That is normal.",
              )}
            {type === "TLS" &&
              help(
                "target",
                <>
                  Up when the TLS handshake succeeds and the certificate is valid for this host. Without a port, 443 is used. An IP address
                  needs a certificate for that address. HTTPS sites don't need this type.
                  <span role="status">
                    {startTls &&
                      ` Port ${startTls} usually starts without TLS and switches with STARTTLS, which isn't supported. Use port ${startTls === "587" ? 465 : 993} if the server has it.`}
                  </span>
                </>,
              )}
            {err("target")}
          </div>
        )}

        <div className={s.field}>
          <label htmlFor={`${uid}-name`}>Name</label>
          <input
            className={s.input}
            placeholder={cron ? "Nightly backup" : (port ? address.trim() : /^\s*https?:\/\/./i.test(address)) ? defaultName(type, address) : "The address's host"}
            {...field("name")}
            {...register("name", {
              maxLength: { value: 100, message: "At most 100 characters" },
              // A cron job has no address to be named after.
              validate: (v, all) => all.type !== "HEARTBEAT" || v.trim() !== "" || "Enter a name",
            })}
          />
          {err("name")}
        </div>

        <div className={styles.row}>
          <div className={s.field}>
            <label htmlFor={`${uid}-type`}>Type</label>
            <select
              className={s.input}
              disabled={editing !== null}
              {...field("type")}
              {...register("type", {
                // What was wrong with a host and port says nothing about a URL, and the other way round.
                onChange: (e: { target: { value: MonitorType } }) => void ((port || isPortType(e.target.value)) && clearErrors("target")),
              })}
            >
              <option value="HTTP">HTTP status</option>
              <option value="KEYWORD">Keyword</option>
              {((features.ports && isMember) || port) &&
                Object.entries(PORT_TYPES).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              {(features.heartbeats || cron) && <option value="HEARTBEAT">Cron job</option>}
            </select>
            {err("type")}
          </div>
          {!cron && (
            <div className={s.field}>
              <label htmlFor={`${uid}-intervalS`}>Interval</label>
              <select className={s.input} {...field("intervalS")} {...register("intervalS")}>
                {intervals.map((i) => (
                  <option key={i} value={String(i)}>
                    Every {formatInterval(i)}
                  </option>
                ))}
              </select>
              {err("intervalS")}
            </div>
          )}
        </div>

        {cron && (
          <>
            <div className={styles.row}>
              <div className={s.field}>
                <label htmlFor={`${uid}-scheduleKind`}>Schedule</label>
                <select
                  className={s.input}
                  {...field("scheduleKind")}
                  {...register("scheduleKind", { onChange: () => clearErrors(["periodS", "cronExpr", "timezone"]) })}
                >
                  <option value="PERIOD">Every N minutes, hours or days</option>
                  <option value="CRON">Cron expression</option>
                </select>
              </div>
              {byExpression ? (
                <div className={s.field}>
                  <label htmlFor={`${uid}-cronExpr`}>Cron expression</label>
                  <input
                    className={s.input}
                    placeholder="0 3 * * *"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    {...field("cronExpr", true)}
                    {...register("cronExpr", { validate: (v) => cronProblem(v) ?? true })}
                  />
                  {help(
                    "cronExpr",
                    <>
                      Minute, hour, day of the month, month and day of the week.
                      <span role="status">{sundayAs7(cronExpr) && " For Sunday, write 0 instead of 7. Friday to Sunday is 5,6,0."}</span>
                    </>,
                  )}
                  {err("cronExpr")}
                </div>
              ) : (
                <div className={s.field}>
                  <label htmlFor={`${uid}-periodS`}>How often it runs</label>
                  <select className={s.input} {...field("periodS", true)} {...register("periodS")}>
                    {withStored(PERIODS_S, stored?.periodS).map((p) => (
                      <option key={p} value={String(p)}>
                        {capital(every(p))}
                      </option>
                    ))}
                  </select>
                  {help("periodS", "The next ping is expected this long after the last one.")}
                  {err("periodS")}
                </div>
              )}
            </div>
            <div className={styles.row}>
              {byExpression && (
                <div className={s.field}>
                  <label htmlFor={`${uid}-timezone`}>Time zone</label>
                  <select className={s.input} {...field("timezone", true)} {...register("timezone")}>
                    {zones.map((z) => (
                      <option key={z} value={z}>
                        {z}
                      </option>
                    ))}
                  </select>
                  {help(
                    "timezone",
                    "The zone the job's own schedule uses. When the clocks change, an hourly job isn't checked during the repeated hour in autumn, and a job in the skipped hour in spring isn't checked that day.",
                  )}
                  {err("timezone")}
                </div>
              )}
              <div className={s.field}>
                <label htmlFor={`${uid}-graceS`}>How long to wait before alerting</label>
                <select className={s.input} {...field("graceS", true)} {...register("graceS")}>
                  {withStored(GRACES_S, stored?.graceS).map((g) => (
                    <option key={g} value={String(g)}>
                      {g === 0 ? "Don't wait" : amount(g)}
                    </option>
                  ))}
                </select>
                {help(
                  "graceS",
                  byExpression
                    ? "Choose longer than the job runs: it pings at its end, and the expression only says when it starts. After this time, the run counts as missed."
                    : "Room for a late start or a longer run. After it, the run counts as missed.",
                )}
                {err("graceS")}
              </div>
            </div>
            {!editing && (
              <p className={styles.help} style={{ margin: 0 }}>
                After saving you get a URL that the job calls at the end of every run. No alert is sent before its first call.
              </p>
            )}
          </>
        )}

        {type === "KEYWORD" && (
          <div className={styles.row}>
            <div className={s.field}>
              <label htmlFor={`${uid}-keyword`}>Keyword</label>
              <input className={s.input} {...field("keyword")} {...register("keyword", { required: "Enter the keyword" })} />
              {err("keyword")}
            </div>
            <div className={s.field}>
              <label htmlFor={`${uid}-keywordMode`}>The page must</label>
              <select className={s.input} {...field("keywordMode")} {...register("keywordMode")}>
                <option value="CONTAINS">contain it</option>
                <option value="NOT_CONTAINS">not contain it</option>
              </select>
              {err("keywordMode")}
            </div>
          </div>
        )}

        {!cron && (
          <>
            <fieldset className={styles.cities} {...field("regions")}>
              <legend>Check from</legend>
              {(regions.data ?? []).map((r) => (
                <label key={r.code} className={styles.check}>
                  <input type="checkbox" value={r.code} {...register("regions")} /> {city(r.code)}
                </label>
              ))}
              {regions.isPending && <span className={s.muted}>Loading cities…</span>}
              {regions.isError && (
                <span role="alert">
                  The cities could not be loaded.{" "}
                  <button type="button" className={s.linkbtn} onClick={() => void regions.refetch()}>
                    Try again
                  </button>
                </span>
              )}
              {err("regions")}
            </fieldset>

            <details className={styles.advanced}>
              <summary>Advanced</summary>
              <div className={styles.advancedBody}>
                {!port && (
                  <div className={styles.row}>
                    <div className={s.field}>
                      <label htmlFor={`${uid}-method`}>Method</label>
                      <select className={s.input} {...field("method")} {...register("method")}>
                        <option value="GET">GET</option>
                        <option value="HEAD">HEAD</option>
                        <option value="POST">POST</option>
                      </select>
                      {err("method")}
                    </div>
                    <div className={s.field}>
                      <label htmlFor={`${uid}-expectStatus`}>Expected status</label>
                      <input className={s.input} {...field("expectStatus", true)} {...register("expectStatus")} />
                      {help("expectStatus", "Codes or ranges that count as up, such as 200-299, 301. Any other code fails the check.")}
                      {err("expectStatus")}
                    </div>
                  </div>
                )}
                <div className={styles.row}>
                  <div className={s.field}>
                    <label htmlFor={`${uid}-timeoutMs`}>Timeout (ms)</label>
                    <input className={s.input} type="number" min={1000} max={30000} step={500} {...field("timeoutMs", true)} {...register("timeoutMs", range(1000, 30000))} />
                    {help("timeoutMs", `How long a city waits for ${type === "TCP" ? "the connection" : type === "TLS" ? "the connection and the handshake" : "the full answer"} before its check fails. 1000 to 30000.`)}
                    {err("timeoutMs")}
                  </div>
                  {!port && (
                    <div className={s.field}>
                      <label htmlFor={`${uid}-maxLatencyMs`}>Max latency (ms)</label>
                      <input className={s.input} type="number" min={1} max={30000} placeholder="No limit" {...field("maxLatencyMs", true)} {...register("maxLatencyMs", range(1, 30000))} />
                      {help("maxLatencyMs", "A correct answer that takes longer than this fails the check. Empty means no limit.")}
                      {err("maxLatencyMs")}
                    </div>
                  )}
                  <div className={s.field}>
                    <label htmlFor={`${uid}-quorum`}>Cities that must agree</label>
                    <input className={s.input} type="number" min={1} placeholder="Majority" {...field("quorum", true)} {...register("quorum", { min: { value: 1, message: "At least 1" } })} />
                    {help("quorum", "How many cities must fail in the same round before it counts as down. Empty means a majority.")}
                    {err("quorum")}
                  </div>
                </div>
                {hasCertificate(type, address) && (
                  <div className={s.field}>
                    <label htmlFor={`${uid}-tlsWarnDays`}>Warn me this many days before</label>
                    <input
                      className={s.input}
                      type="number"
                      min={1}
                      max={90}
                      {...field("tlsWarnDays", true)}
                      {...register("tlsWarnDays", {
                        required: "Use 1 to 90",
                        ...range(1, 90),
                        validate: (v) => Number.isInteger(Number(v)) || "Use a whole number",
                      })}
                    />
                    {help("tlsWarnDays", "The first warning is sent this many days before the certificate expires. 1 to 90.")}
                    {err("tlsWarnDays")}
                  </div>
                )}
                {!port && (
                  <>
                    <div className={s.field}>
                      {editing && !replaceHeaders ? (
                        <>
                          <span className={styles.label}>Headers</span>
                          <div className={styles.headerNames}>
                            <span>{editing.headerNames.length ? editing.headerNames.join(", ") : "None"}</span>
                            <span className={s.muted}>Values are never shown.</span>
                            <button type="button" className={cx(s.btn, s.line, s.sm)} onClick={() => setReplaceHeaders(true)}>
                              Replace headers
                            </button>
                          </div>
                        </>
                      ) : (
                        <>
                          <label htmlFor={`${uid}-headers`}>Headers</label>
                          <textarea
                            className={cx(s.input, styles.area)}
                            rows={3}
                            placeholder={"Authorization: Bearer …\nX-Env: production"}
                            {...field("headers")}
                            {...register("headers")}
                          />
                        </>
                      )}
                      {err("headers")}
                    </div>
                    {method === "POST" && (
                      <div className={s.field}>
                        <label htmlFor={`${uid}-body`}>Body</label>
                        <textarea className={cx(s.input, styles.area)} rows={3} {...field("body")} {...register("body")} />
                        {err("body")}
                      </div>
                    )}
                    <label className={styles.check}>
                      <input type="checkbox" {...field("followRedirects", finalCertificateOnly)} {...register("followRedirects")} /> Follow redirects
                    </label>
                    {finalCertificateOnly &&
                      help("followRedirects", "After a redirect, only the certificate of the final address is watched.")}
                  </>
                )}
              </div>
            </details>
          </>
        )}

        {hasServices && (
          <div className={s.field}>
            <label htmlFor={`${uid}-services`}>Services deployed to this site</label>
            <input
              className={s.input}
              placeholder="api, web"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              {...field("services", true)}
              {...register("services", { validate: checkServices })}
            />
            {help(
              "services",
              <>
                Up to {MAX_SERVICES} names, separated by commas, exactly as your pipeline sends them.{" "}
                {cron ? "An incident names a deploy that was close in time." : "Their deploys are marked on the charts, and an incident names one that was close in time."}{" "}
                {isGuest ? "Sending deploys needs an account." : "Sending deploys needs an API token from Settings."}
              </>,
            )}
            {err("services")}
          </div>
        )}

        <div className={styles.buttons}>
          <button className={cx(s.btn, s.primary)} type="submit" disabled={isSubmitting}>
            {isSubmitting ? "Saving…" : editing ? "Save changes" : "Create monitor"}
          </button>
          <Link className={cx(s.btn, s.line)} to={editing ? `/app/monitors/${editing.id}` : "/app"}>
            Cancel
          </Link>
        </div>
      </form>
    </section>
  );
}

export default MonitorForm;

// "Try it" asks only for a URL (spec 5.3), so an empty name falls back to the target's host.
function defaultName(type: MonitorType, target: string): string {
  const text = target.trim();
  let host = "";
  try {
    host = isPortType(type) ? hostOf(text) : new URL(text).hostname;
  } catch {
    // Not a URL yet: its text is the name.
  }
  return (host || text).slice(0, 100);
}
