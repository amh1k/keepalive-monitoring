import { useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { useCallback, type ReactNode } from "react";
import { Navigate, useLocation } from "react-router";
import { api, ApiError, refreshSession } from "../api/client";
import { keys } from "../api/queries";
import type { User } from "../api/types";
import { LoadError, Loading } from "../components/LoadState";
import { CONNECT_PATH, keepRequest, keptRequest } from "./connectRequest";

const isUnauthenticated = (e: unknown) => e instanceof ApiError && e.status === 401;

/**
 * The signed-in user, or null. An expired access token is refreshed once first, so a reload
 * after 15 minutes keeps the session.
 */
export async function fetchMe(): Promise<User | null> {
  const get = async () => (await api<{ user: User }>("/api/v2/auth/me")).user;
  try {
    return await get();
  } catch (e) {
    if (!isUnauthenticated(e)) throw e;
  }
  if ((await refreshSession()) === "signed-out") return null;
  try {
    return await get();
  } catch (e) {
    if (isUnauthenticated(e)) return null;
    throw e;
  }
}

export function useMe(): UseQueryResult<User | null> {
  return useQuery({ queryKey: keys.me, queryFn: fetchMe, retry: false, staleTime: 60_000 });
}

/** "Try it": reuse any session, and only then create a guest (D29). The caller puts the user in the cache. */
export async function startSession(): Promise<User> {
  return (await fetchMe()) ?? (await api<{ user: User }>("/api/v2/auth/guest", { method: "POST" })).user;
}

/** Signs out: ends the refresh token family and clears every cached query. */
export function useSignOut(): () => Promise<void> {
  const qc = useQueryClient();
  return useCallback(async () => {
    try {
      await api("/api/v2/auth/logout", { method: "POST" });
    } finally {
      qc.clear();
      qc.setQueryData(keys.me, null);
    }
  }, [qc]);
}

/** A path inside the app that is safe to send the user to after sign-in. */
export function safeNext(next: string | null): string {
  return next && next.startsWith("/") && !next.startsWith("//") && !next.startsWith("/\\") ? next : "/app";
}

export function RequireUser({ children }: { children: ReactNode }): ReactNode {
  const me = useMe();
  const location = useLocation();
  if (me.isPending) return <Loading />;
  if (me.isError) return <LoadError what="Your account" onRetry={() => void me.refetch()} />;
  // An app's request must get through sign-in and the choice about guest monitors.
  const connect = location.pathname === CONNECT_PATH && (!me.data || me.data.isGuest || me.data.pendingMerge != null)
    && (location.search ? keepRequest(location.search) : keptRequest() !== "");
  if (!me.data) {
    if (connect) return <Navigate to={`/login?next=${CONNECT_PATH}`} replace />;
    const next = encodeURIComponent(location.pathname + location.search);
    return <Navigate to={`/login?next=${next}`} replace />;
  }
  // Guest monitors that didn't fit wait for a choice: that screen comes first (guest-to-account design).
  if (me.data.pendingMerge && location.pathname !== "/app/keep-monitors") return <Navigate to="/app/keep-monitors" replace />;
  return children;
}
