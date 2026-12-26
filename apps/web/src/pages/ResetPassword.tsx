import { zodResolver } from "@hookform/resolvers/zod";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import { Link, useParams } from "react-router";
import type { z } from "zod";
import { api, ApiError } from "../api/client";
import { keys } from "../api/queries";
import type { Provider } from "../api/types";
import { usePageTitle } from "../app/usePageTitle";
import { credentialsSchema } from "../auth/credentials";
import f from "../auth/Form.module.css";
import { formMessage } from "../auth/messages";
import { PROVIDER_NAME } from "../auth/oauth";
import s from "../components/app.module.css";
import ex from "../landing/exhibit.module.css";
import { cx } from "../landing/motion";
import a from "./Auth.module.css";

const schema = credentialsSchema.pick({ password: true });
type Values = z.infer<typeof schema>;

const FAILED = {
  LINK_EXPIRED: "This link has expired.",
  LINK_INVALID: "This link isn't valid any more. It may have been used already.",
};

/** What the reset left in place. An older API answers 204, without it. */
type Access = { linked: Provider[]; apiTokens: number; readTokens?: number };

type Result = { kind: "done"; still: string } | { kind: "link"; text: string } | { kind: "error"; text: string };

/** What still gives access, in sentences; empty when nothing does. */
function stillWorks(access: Access | undefined): string {
  const names = (access?.linked ?? []).map((p) => PROVIDER_NAME[p]);
  const n = access?.apiTokens ?? 0;
  const read = access?.readTokens ?? 0;
  const reads = "can read your monitors, incidents and deploys.";
  return [
    names.length && `${names.join(" and ")} ${names.length > 1 ? "are" : "is"} still linked and can sign in to this account.`,
    n && (n === 1
      ? `1 API token still works; it ${read ? reads : "can only record deploys."}`
      : `${n} API tokens still work; ${read ? `${read} of them ${reads}` : "they can only record deploys."}`),
  ].filter(Boolean).join(" ");
}

function failure(e: unknown): Result {
  if (e instanceof ApiError) {
    if (e.code === "LINK_EXPIRED" || e.code === "LINK_INVALID") return { kind: "link", text: FAILED[e.code] };
    // A token too long to be one of ours.
    if (e.code === "VALIDATION_FAILED" && e.details?.some((d) => d.path[0] === "token")) {
      return { kind: "link", text: FAILED.LINK_INVALID };
    }
  }
  return { kind: "error", text: formMessage(e, "We couldn't change your password.") };
}

/** /reset-password/:token. Nothing is sent until the button is pressed (link prefetchers, D64). */
export function ResetPassword() {
  usePageTitle("Set a new password");
  const id = useId();
  const qc = useQueryClient();
  const params = useParams();
  const [token] = useState(params.token ?? "");
  const [result, setResult] = useState<Result | null>(null);
  const message = useRef<HTMLParagraphElement>(null);
  const { register, handleSubmit, formState } = useForm<Values>({ resolver: zodResolver(schema) });
  const { errors, isSubmitting } = formState;

  // Takes the token out of the address bar and the history. Not a router navigation, so the page and its
  // token stay. The router keeps its own position in history.state.
  useEffect(() => {
    if (token) window.history.replaceState(window.history.state, "", "/reset-password");
  }, [token]);

  // The pressed button is gone or was disabled, so the result takes the focus.
  useEffect(() => {
    if (result) message.current?.focus();
  }, [result]);

  const submit = handleSubmit(async ({ password }) => {
    setResult(null);
    let access: Access | undefined;
    try {
      access = await api<Access | undefined>("/api/v2/auth/reset-password", { method: "POST", json: { token, password } });
    } catch (e) {
      setResult(failure(e));
      return;
    }
    // The reset ended the account's sessions. Forget what they loaded, then ask who is signed in: this
    // browser may hold a guest or another account, whose session goes on.
    await qc.cancelQueries();
    qc.removeQueries({ predicate: (q) => q.queryKey[0] !== keys.me[0] });
    qc.setQueryData(keys.me, null);
    void qc.invalidateQueries({ queryKey: keys.me });
    setResult({ kind: "done", still: stillWorks(access) });
  });

  const askAgain = <Link to="/forgot-password">Ask for a new link</Link>;
  const form = token !== "" && (result === null || result.kind === "error");
  return (
    <section className={a.page}>
      <h1>Set a new password</h1>
      <div className={cx(ex.ex, a.panel, !form && a.sent)}>
        {form ? (
          <form className={f.form} onSubmit={submit} noValidate>
            {result?.kind === "error" && (
              <p ref={message} tabIndex={-1} className={f.formError} role="alert">
                {result.text}
              </p>
            )}
            <div className={f.field}>
              <label htmlFor={`${id}-password`}>New password</label>
              <input
                id={`${id}-password`}
                type="password"
                autoComplete="new-password"
                aria-invalid={errors.password ? true : undefined}
                aria-describedby={errors.password ? `${id}-password-error` : undefined}
                {...register("password")}
              />
              {errors.password && (
                <span id={`${id}-password-error`} className={f.fieldError}>
                  {errors.password.message}
                </span>
              )}
            </div>
            <button className={f.submit} type="submit" disabled={isSubmitting}>
              {isSubmitting ? "Please wait…" : "Set new password"}
            </button>
          </form>
        ) : result?.kind === "done" ? (
          <>
            <p ref={message} tabIndex={-1}>
              Your password is changed and every device is signed out. <Link to="/login">Sign in</Link>
            </p>
            {result.still && (
              <p>
                {result.still} If you don&apos;t recognise one of these,{" "}
                <Link to="/login?next=%2Fapp%2Fsettings">sign in and remove it in Settings</Link>.
              </p>
            )}
          </>
        ) : result?.kind === "link" ? (
          <p ref={message} tabIndex={-1} role="alert" className={s.err}>
            {result.text} {askAgain}
          </p>
        ) : (
          <p>This page only works from the link in the reset email. {askAgain}</p>
        )}
      </div>
    </section>
  );
}

export default ResetPassword;
