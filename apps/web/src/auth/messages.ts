import { ApiError } from "../api/client";

/** The text shown on a form for an API error. */
export function formMessage(e: unknown): string {
  if (!(e instanceof ApiError)) return "Something went wrong. Try again.";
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
    default:
      return e.message;
  }
}
