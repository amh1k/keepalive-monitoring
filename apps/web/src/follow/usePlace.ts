import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation, useSearchParams } from "react-router";
import { stepFrom } from "./address";
import type { StepId } from "./round";

const OWN = "follow";
const read = (p: URLSearchParams) => ({ step: stepFrom(p), region: p.get("city") });

/**
 * The step and the city in the page's address, so a link opens exactly this view. Changing them adds nothing to the
 * history. `visit` rises when the address was changed from outside, by a link or the browser: start again from it.
 */
export function usePlace() {
  const [params, setParams] = useSearchParams();
  const { key, state } = useLocation();
  const [at, setAt] = useState({ key, visit: 0, first: read(params) });
  if (at.key !== key) {
    const own = (state as { by?: string } | null)?.by === OWN;
    setAt(own ? { ...at, key } : { key, visit: at.visit + 1, first: read(params) });
  }
  // Two changes in a row: the second one must see the first, before the address has it.
  const latest = useRef(params);
  useEffect(() => {
    latest.current = params;
  }, [params]);
  const put = useCallback(
    (change: Record<string, string | null>) => {
      const next = new URLSearchParams(latest.current);
      for (const [k, v] of Object.entries(change)) {
        if (v === null) next.delete(k);
        else next.set(k, v);
      }
      if (next.toString() === latest.current.toString()) return;
      latest.current = next;
      setParams(next, { replace: true, preventScrollReset: true, state: { by: OWN } });
    },
    [setParams],
  );
  const onPlace = useCallback((step: StepId, city: string) => put({ step, city: city || null }), [put]);
  return { params, first: at.first, visit: at.visit, put, onPlace };
}
