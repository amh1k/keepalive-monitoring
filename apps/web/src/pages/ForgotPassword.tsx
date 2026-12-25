import { zodResolver } from "@hookform/resolvers/zod";
import { useEffect, useId, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import { Link } from "react-router";
import type { z } from "zod";
import { api } from "../api/client";
import { usePageTitle } from "../app/usePageTitle";
import { credentialsSchema } from "../auth/credentials";
import f from "../auth/Form.module.css";
import { formMessage } from "../auth/messages";
import ex from "../landing/exhibit.module.css";
import { cx } from "../landing/motion";
import a from "./Auth.module.css";

const schema = credentialsSchema.pick({ email: true });
type Values = z.infer<typeof schema>;

/** /forgot-password. The answer is the same for every address, so it doesn't say who has an account (D77). */
export function ForgotPassword() {
  usePageTitle("Reset your password");
  const id = useId();
  const [result, setResult] = useState<{ sent: true } | { error: string } | null>(null);
  const message = useRef<HTMLParagraphElement>(null);
  const { register, handleSubmit, formState } = useForm<Values>({ resolver: zodResolver(schema) });
  const { errors, isSubmitting } = formState;
  const sent = result !== null && "sent" in result;

  // The pressed button is gone or was disabled, so the answer takes the focus.
  useEffect(() => {
    if (result) message.current?.focus();
  }, [result]);

  const submit = handleSubmit(async (json) => {
    setResult(null);
    try {
      await api("/api/v2/auth/forgot-password", { method: "POST", json });
      setResult({ sent: true });
    } catch (e) {
      setResult({ error: formMessage(e, "We couldn't send the link.") });
    }
  });

  return (
    <section className={a.page}>
      <h1>Reset your password</h1>
      <div className={cx(ex.ex, a.panel, sent && a.sent)}>
        {sent ? (
          <>
            <p ref={message} tabIndex={-1}>
              If that address has an account, we&apos;ve sent a link. It works for 30 minutes.
            </p>
            <p className={a.quiet}>
              If you signed up but never confirmed your email, there is no account yet.{" "}
              <Link to="/register">Sign up again</Link>.
            </p>
          </>
        ) : (
          <form className={f.form} onSubmit={submit} noValidate>
            {result && "error" in result && (
              <p ref={message} tabIndex={-1} className={f.formError} role="alert">
                {result.error}
              </p>
            )}
            <div className={f.field}>
              <label htmlFor={`${id}-email`}>Email</label>
              <input
                id={`${id}-email`}
                type="email"
                autoComplete="username"
                aria-invalid={errors.email ? true : undefined}
                aria-describedby={errors.email ? `${id}-email-error` : undefined}
                {...register("email")}
              />
              {errors.email && (
                <span id={`${id}-email-error`} className={f.fieldError}>
                  {errors.email.message}
                </span>
              )}
            </div>
            <button className={f.submit} type="submit" disabled={isSubmitting}>
              {isSubmitting ? "Please wait…" : "Send the link"}
            </button>
          </form>
        )}
      </div>
      <p className={a.alt}>
        <Link to="/login">Back to sign in</Link>
      </p>
    </section>
  );
}

export default ForgotPassword;
