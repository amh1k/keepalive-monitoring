import { useCallback, useState } from "react";
import { useSearchParams } from "react-router";
import { stepFrom } from "./address";
import type { StepId } from "./round";

/** The step and the city in the page's address, so a link opens exactly this view. Changing them adds nothing to the history. */
export function usePlace() {
  const [params, setParams] = useSearchParams();
  const [first] = useState(() => ({ step: stepFrom(params), region: params.get("city") }));
  const put = useCallback(
    (change: Record<string, string | null>) =>
      setParams(
        (p) => {
          for (const [k, v] of Object.entries(change)) {
            if (v === null) p.delete(k);
            else p.set(k, v);
          }
          return p;
        },
        { replace: true, preventScrollReset: true },
      ),
    [setParams],
  );
  const onPlace = useCallback((step: StepId, city: string) => put({ step, city: city || null }), [put]);
  return { params, first, put, onPlace };
}
