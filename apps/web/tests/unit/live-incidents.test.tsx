import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { keys } from "../../src/api/queries";
import { useLive } from "../../src/live/useLive";
import type { EventSourceLike } from "../../src/live/stream";
import { liveJson } from "../fixtures";

const ID = "11111111-1111-4111-8111-111111111111";
const T = Date.UTC(2026, 11, 22, 10, 0, 0);

function setup(openIncidents: { monitorId: string }[]) {
  const qc = new QueryClient();
  qc.setQueryData(keys.incidents({ status: "open" }), openIncidents);
  const refetch = vi.spyOn(qc, "invalidateQueries").mockResolvedValue();
  let live: (e: MessageEvent<string>) => void = () => {};
  const open = (): EventSourceLike => ({
    readyState: 1,
    onerror: null,
    addEventListener: (type, fn) => void (type === "live" && (live = fn)),
    close: () => {},
  });
  renderHook(() => useLive([ID], { onUpdate: () => {}, onReady: () => {} }, open), {
    wrapper: ({ children }) => (
      <QueryClientProvider client={qc}>
        <MemoryRouter>{children}</MemoryRouter>
      </QueryClientProvider>
    ),
  });
  const send = (round: number, verdict: string) =>
    act(() => live({ data: JSON.stringify(liveJson(ID, "fra", T + round * 60_000, verdict, 100, verdict === "VERDICT_UP")) } as MessageEvent<string>));
  return { qc, refetch, send };
}

describe("live updates keep the open incidents current", () => {
  it("the second Down round refetches, because that is when the incident opens", () => {
    const { refetch, send } = setup([]);
    send(0, "VERDICT_UP");
    send(1, "VERDICT_DOWN");
    refetch.mockClear();
    send(2, "VERDICT_DOWN");
    expect(refetch).toHaveBeenCalledWith({ queryKey: keys.incidentsAll });
  });

  it("the second good round refetches, because that is when the incident is resolved", () => {
    const { refetch, send } = setup([{ monitorId: ID }]);
    send(0, "VERDICT_DOWN");
    send(1, "VERDICT_UP");
    refetch.mockClear();
    send(2, "VERDICT_UP");
    expect(refetch).toHaveBeenCalledWith({ queryKey: keys.incidentsAll });
  });

  it("a long outage or a healthy monitor does not refetch every round", () => {
    for (const [incidents, verdict] of [[[{ monitorId: ID }], "VERDICT_DOWN"], [[], "VERDICT_UP"]] as const) {
      const { refetch, send } = setup([...incidents]);
      for (const round of [0, 1, 2]) send(round, verdict);
      expect(refetch).not.toHaveBeenCalled();
    }
  });
});
