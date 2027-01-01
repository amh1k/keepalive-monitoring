import type { StoredRound, Subject } from "./round";
import sample from "./sample.json";

/**
 * A round of our public demo, recorded in production on 25 December 2026 and bundled, so the page works without the
 * API. The settings are the demo monitors' own (apps/api/src/demo/service.ts).
 */
export const SAMPLE: Subject = {
  kind: "recorded",
  monitor: {
    ...sample.monitor,
    type: "HTTP",
    target: null,
    timeoutMs: 10_000,
    failureThreshold: 2,
    recoveryThreshold: 2,
    followRedirects: false,
    maxLatencyMs: null,
  },
  round: sample.round as StoredRound,
};
