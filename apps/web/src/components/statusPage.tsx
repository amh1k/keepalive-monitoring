import { Link } from "react-router";
import { ApiError } from "../api/client";
import { formMessage } from "../auth/messages";
import ex from "../landing/exhibit.module.css";
import { cx } from "../landing/motion";
import s from "./app.module.css";

export const MAX_PAGES = 2;
export const MAX_PAGE_MONITORS = 20;
export const TWO_MINUTES = "It can take two minutes to disappear";

/** No answer, or a server error in the middle of it: the change may have been made. */
const isUnsure = (e: unknown): e is ApiError => e instanceof ApiError && (e.status === 0 || (e.status >= 500 && e.code !== "UNAVAILABLE"));

/** The API's refusals as sentences. `unsure` goes on after "No answer came, so", for when nobody knows whether it worked. */
export function statusPageMessage(e: unknown, unsure: string): string {
  if (isUnsure(e)) return `${e.status === 0 ? "No answer came" : "The server reported an error"}, so ${unsure}`;
  switch (e instanceof ApiError ? e.code : "") {
    case "SLUG_TAKEN":
      return "This address is already taken. Choose another one.";
    case "STATUS_PAGE_LIMIT":
      return `An account can have at most ${MAX_PAGES} status pages. Delete one to make another.`;
    case "STATUS_NOT_CONFIGURED":
      return "This server has no public address for status pages yet, so the page can't be published. It stays saved here.";
    case "GUEST_NOT_ALLOWED":
      return "Guests can't do this. Create an account first.";
    case "DEMO_MONITOR_READONLY":
      return "Demo monitors can't be on a status page. Remove the demo monitor from the list and save again.";
    case "STATUS_UPDATE_LIMIT":
      return "This incident already has 20 updates. An incident can have at most 20 public updates.";
    case "UNAVAILABLE":
      return "This can't be saved right now. Nothing was changed. Try again in a moment.";
    default:
      return formMessage(e, "This didn't work.");
  }
}

/** The API's own message for one field: `path` as in its error details, for example "monitors.0.displayName". */
export const fieldIssue = (e: ApiError | null, path: string) => e?.details?.find((d) => d.path.join(".") === path)?.message;

export const TITLE_RULE = "Enter a title of 1 to 100 characters in one line.";

export function PublishedState({ published }: { published: boolean }) {
  return (
    <span className={cx(s.st, published ? s.res : s.mute)} data-testid="page-state">
      <i className={cx(ex.cell, published ? ex.ok : ex.none)} aria-hidden="true" />
      {published ? "Published" : "Not published"}
    </span>
  );
}

/** A guest's view of every status page screen. */
export function StatusPagesForGuests() {
  return (
    <p className={s.muted} style={{ margin: 0 }}>
      Status pages need an account: a guest account and its monitors are deleted 24 hours after the last visit, and a public page would go
      with them. <Link to="/register">Create an account</Link> to make one. The monitors you added stay.
    </p>
  );
}
