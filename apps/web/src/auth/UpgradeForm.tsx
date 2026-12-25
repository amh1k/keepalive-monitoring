import { useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { api } from "../api/client";
import { keys } from "../api/queries";
import type { User } from "../api/types";
import { CredentialsForm } from "./CredentialsForm";
import { ProviderButtons } from "./ProviderButtons";

/**
 * "Save my monitors": gives the guest a pending email and mails the link; the guest becomes an account,
 * monitors and all, when it is clicked (email verification design).
 */
export function UpgradeForm({ onSent }: { onSent?(): void }): ReactNode {
  const qc = useQueryClient();
  return (
    <>
      {/* The guest's own session starts a link, so the provider converts this guest (D70). */}
      <ProviderButtons link returnTo="/app" />
      <CredentialsForm
      mode="new"
      submitLabel="Save my monitors"
      onSubmit={async (values) => {
        const { user } = await api<{ user: User }>("/api/v2/auth/upgrade", { method: "POST", json: values });
        qc.setQueryData(keys.me, user);
        await qc.invalidateQueries({ queryKey: keys.me });
        onSent?.();
      }}
      />
    </>
  );
}
