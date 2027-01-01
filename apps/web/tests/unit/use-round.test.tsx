import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useRound } from "../../src/api/queries";
import type { RoundAlert, RoundDetail } from "../../src/api/types";
import { apiError, server, url } from "../server";

const AT = "2026-12-25T15:15:49.283Z";
const alert: RoundAlert = {
  channelType: "DISCORD", channelName: "Ops", event: "DOWN", status: "PENDING", skipReason: null, queuedAt: AT, deliveredAt: null, attempts: 0,
};
const detail = (closedAt: string | null, alerts: RoundAlert[] = []): RoundDetail => ({
  round: {
    scheduledAt: AT, dispatchedAt: AT, deadlineAt: AT, closedAt, closeReason: null, verdict: null, reporting: null, failures: null,
    expectedRegions: ["fra"], quorum: 1, results: [], before: [], incident: null, alerts,
  },
  previousAt: null, nextAt: null,
});

/** Answers in turn, the last one again and again. The requests made so far are in `seen`. */
function read(...answers: (() => Response)[]) {
  const seen: string[] = [];
  server.use(http.get(url("/api/v2/monitors/m1/rounds/:at"), ({ params }) => {
    seen.push(String(params.at));
    return (answers[seen.length - 1] ?? answers.at(-1)!)();
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 1 } } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return { seen, ...renderHook(() => useRound("m1", AT), { wrapper }) };
}
const ok = (d: RoundDetail) => () => HttpResponse.json(d);

describe("useRound", () => {
  afterEach(() => void vi.useRealTimers());

  it("reads an open round, and one with an alert on its way, every 5 s until both are done", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { seen, result } = read(ok(detail(null)), ok(detail(AT, [alert])), ok(detail(AT, [{ ...alert, status: "DELIVERED" }])));
    await waitFor(() => expect(result.current.data?.round.closedAt).toBeNull());
    expect(seen).toEqual([AT]);
    await vi.advanceTimersByTimeAsync(5100);
    await waitFor(() => expect(result.current.data?.round.alerts[0]?.status).toBe("PENDING"));
    await vi.advanceTimersByTimeAsync(5100);
    await waitFor(() => expect(result.current.data?.round.alerts[0]?.status).toBe("DELIVERED"));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(seen).toHaveLength(3);
  });

  it.each([404, 400])("doesn't ask again after %i", async (status) => {
    const { seen, result } = read(() => apiError(status, "NOT_FOUND"));
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(seen).toHaveLength(1);
  });

  it("asks once more after a server error", async () => {
    const { seen, result } = read(() => apiError(503, "DB_UNAVAILABLE"), ok(detail(AT)));
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(seen).toHaveLength(2);
  });
});
