// What a connection may do: the user's answer on the Allow page, stored with the grant (docs/PRODUCT_SPEC.md 4.13).

export type Access = "read" | "write";

/** What the user allowed. `monitorIds` null: all monitors, also ones made later. */
export type Limits = { access: Access; monitorIds: string[] | null };

/** One Allow, as every request of its app gets it. `appHost` null: the app only registered, so nobody vouches for its name. */
export type Connection = Limits & { grantId: string; appName: string; appHost: string | null };

/**
 * The scopes column. The version before this one lets a grant in when it finds "read" there, and doesn't know the other
 * limits. So only a grant without limits has it. A CHECK in the database holds the columns together.
 */
export const storedScopes = (l: Limits): string[] => (l.access === "read" && l.monitorIds === null ? ["read"] : ["limited"]);

/** The scope as apps see it. */
export const scopeOf = (access: Access): string => (access === "write" ? "read write" : "read");

/** How a registered app is stored instead of the address of a document. */
export const REGISTERED = "urn:keepalive:app:";

/** The host of the app's document, or null for an app that only registered. */
export const hostOf = (clientId: string): string | null => (clientId.startsWith(REGISTERED) ? null : new URL(clientId).host);
