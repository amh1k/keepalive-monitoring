import { ApiError } from "../api/client";

/** The text shown on a form for an API error. `failed` says what didn't work, for errors that don't say it themselves. */
export function formMessage(e: unknown, failed: string): string {
  const unexplained = `${failed} Try again in a moment.`;
  if (!(e instanceof ApiError)) return unexplained;
  switch (e.code) {
    case "INVALID_CREDENTIALS":
      return "The email or password is wrong.";
    case "EMAIL_NOT_CONFIRMED":
      return "Confirm your email first. Open the link we sent you, or send it again below.";
    case "EMAIL_TAKEN":
      return "An account with this email already exists. Sign in instead.";
    case "RATE_LIMITED":
      return "Too many attempts. Wait a minute and try again.";
    case "NETWORK":
    case "TIMEOUT":
      return "The server could not be reached. Try again in a moment.";
    case "VALIDATION_FAILED":
      return e.details?.map((d) => d.message).join(" ") || e.message;
    case "INTERNAL":
      return unexplained;
    default:
      // A gateway's error page has no message of ours.
      if (e.code.startsWith("HTTP_")) return unexplained;
      return e.message;
  }
}
