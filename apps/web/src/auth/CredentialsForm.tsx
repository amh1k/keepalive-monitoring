import { zodResolver } from "@hookform/resolvers/zod";
import { useId, useState } from "react";
import { useForm } from "react-hook-form";
import type { z } from "zod";
import { credentialsSchema, loginSchema, type Credentials } from "./credentials";
import { formMessage } from "./messages";
import styles from "./Form.module.css";

type Props = {
  /** "login" accepts any password; "new" enforces the API's password rules. */
  mode: "login" | "new";
  submitLabel: string;
  onSubmit(values: Credentials): Promise<void>;
};

/** Email and password, with field errors from the schema and a form error from the API. */
export function CredentialsForm({ mode, submitLabel, onSubmit }: Props) {
  const id = useId();
  const [formError, setFormError] = useState<string | null>(null);
  const schema: z.ZodType<Credentials, Credentials> = mode === "new" ? credentialsSchema : loginSchema;
  const { register, handleSubmit, formState } = useForm<Credentials>({ resolver: zodResolver(schema) });
  const { errors, isSubmitting } = formState;

  const submit = handleSubmit(async (values) => {
    setFormError(null);
    try {
      await onSubmit(values);
    } catch (e) {
      setFormError(formMessage(e, mode === "login" ? "We couldn't sign you in." : "We couldn't create your account."));
    }
  });

  return (
    <form className={styles.form} onSubmit={submit} noValidate>
      {formError && (
        <p className={styles.formError} role="alert">
          {formError}
        </p>
      )}
      <div className={styles.field}>
        <label htmlFor={`${id}-email`}>Email</label>
        <input
          id={`${id}-email`}
          type="email"
          autoComplete={mode === "new" ? "email" : "username"}
          aria-invalid={errors.email ? true : undefined}
          {...register("email")}
        />
        {errors.email && <span className={styles.fieldError}>{errors.email.message}</span>}
      </div>
      <div className={styles.field}>
        <label htmlFor={`${id}-password`}>Password</label>
        <input
          id={`${id}-password`}
          type="password"
          autoComplete={mode === "new" ? "new-password" : "current-password"}
          aria-invalid={errors.password ? true : undefined}
          {...register("password")}
        />
        {errors.password && <span className={styles.fieldError}>{errors.password.message}</span>}
      </div>
      <button className={styles.submit} type="submit" disabled={isSubmitting}>
        {isSubmitting ? "Please wait…" : submitLabel}
      </button>
    </form>
  );
}
