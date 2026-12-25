import app from "./app.module.css";
import { cx } from "../landing/motion";
import ex from "../landing/exhibit.module.css";
import s from "./LoadState.module.css";

/** Hollow cells where the real ones will be. They appear only if loading takes longer than 200 ms. */
export function Loading({ rows = 3, label = "Loading…" }: { rows?: number; label?: string }) {
  return (
    <div role="status" className={cx(ex.ex, s.loading)}>
      <span className={ex.vh}>{label}</span>
      {Array.from({ length: rows }, (_, i) => (
        <span key={i} className={s.row} aria-hidden="true">
          <i className={s.name} />
          <i className={cx(ex.cell, ex.none)} />
          <i className={cx(ex.cell, ex.none)} />
          <i className={cx(ex.cell, ex.none)} />
        </span>
      ))}
    </div>
  );
}

/** Says what could not be loaded, that checks run elsewhere, and offers another try. */
export function LoadError({ what, onRetry }: { what: string; onRetry(): void }) {
  return (
    <div role="alert" className={s.error}>
      <p>
        {what} could not be loaded. Checks and alerts run separately, so they may still be working.
      </p>
      <button type="button" className={cx(app.btn, app.line)} onClick={onRetry}>
        Try again
      </button>
    </div>
  );
}
