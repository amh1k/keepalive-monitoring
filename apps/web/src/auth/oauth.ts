import { useState } from "react";
import { api, ApiError } from "../api/client";
import type { Provider } from "../api/types";
import { browser } from "./redirect";

export const PROVIDER_NAME: Record<Provider, string> = { github: "GitHub", google: "Google" };

const asProvider = (v: string | null): Provider | null => (v === "github" || v === "google" ? v : null);

/** The callback's ?oauth_error=… as a sentence. Unknown codes get the generic one, never the raw value. */
export function oauthMessage(code: string, provider: string | null): string {
  const p = asProvider(provider);
  const name = p ? PROVIDER_NAME[p] : "The provider";
  switch (code) {
    case "CANCELLED":
      return "Sign-in was cancelled.";
    case "STATE_INVALID":
      return "That sign-in link expired or was opened in another browser. Try again.";
    case "ACCOUNT_EXISTS":
      return `An account with this email already exists. Sign in the way you did before, then link ${p ? name : "it"} in Settings.`;
    case "NO_VERIFIED_EMAIL":
      return `${name} didn't share a verified email. Verify one there and try again.`;
    case "IDENTITY_IN_USE":
      return `This ${p ? name : ""} account is already linked to another Keepalive account.`.replace("  ", " ");
    case "PROVIDER_ALREADY_LINKED":
      return `A different ${p ? name : ""} account is already linked. Unlink it first.`.replace("  ", " ");
    default:
      return `${p ? `${name} sign-in` : "Sign-in"} failed. Try again in a minute.`;
  }
}

/** /app or a path under it, else undefined (the API refuses anything else). */
export function appReturnTo(next: string | null): string | undefined {
  if (!next || next.length > 2000 || next.includes("//") || next.includes("\\")) return undefined;
  return /^\/app(?:[/?#]|$)/.test(next) ? next : undefined;
}

/** Starts a provider sign-in: asks the API for the authorize URL, then leaves for it. */
export function useStartProvider() {
  const [pending, setPending] = useState<Provider | null>(null);
  const [error, setError] = useState<string | null>(null);
  const start = async (p: Provider, body: { link?: boolean; returnTo?: string }) => {
    setPending(p);
    setError(null);
    try {
      const { url } = await api<{ url: string }>(`/api/v2/auth/oauth/${p}/start`, { method: "POST", json: body });
      browser.go(url);
    } catch (e) {
      setPending(null);
      setError(e instanceof ApiError ? e.message : `${PROVIDER_NAME[p]} sign-in could not start. Try again.`);
    }
  };
  return { start, pending, error };
}
