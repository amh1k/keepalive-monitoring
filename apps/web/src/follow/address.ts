import { STEPS, type StepId } from "./round";

/** The page of one round. The time is the one the API gives, so the link finds exactly that round. */
export const roundPath = (monitorId: string, at: string) => `/app/monitors/${monitorId}/rounds/${encodeURIComponent(at)}`;

/** The step named in the address, or the first one. */
export const stepFrom = (p: URLSearchParams): StepId => STEPS.find((s) => s === p.get("step")) ?? "due";
