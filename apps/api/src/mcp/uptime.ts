// Availability for both kinds of connection: numbers and our own words, nothing that someone else wrote.
import { z } from "zod";
import { type Availability, PERIOD_NAMES, type PeriodAvailability } from "../monitors/uptime.js";

const fields = {
  percent: z.number().nullable().describe("Passed rounds of all that passed or failed, rounded down. null: no data. For a cron job a round is one run"),
  dataCovers: z.string().nullable().describe('"3 days": there is only data for that long. null: for the whole period'),
};

/** In the list. */
export const availability30d = z.object(fields).describe("The last 30 UTC days, today included");

export const toAvailability30d = (a: Availability | undefined): z.infer<typeof availability30d> =>
  ({ percent: a?.availability ?? null, dataCovers: a?.covers ?? null });

/** Of one monitor. */
export const availability = z.array(z.object({
  period: z.enum(PERIOD_NAMES).describe("24h: until now. The others: UTC days, today included"), ...fields,
  rounds: z.number().describe("Passed and failed ones"), failedRounds: z.number(),
  roundsWithoutResult: z.number().describe("In none of the other numbers"),
  incidents: z.number().describe("Open at some time in the period. A failed round doesn't always open one"),
  incidentMs: z.number().nullable().describe("How long the incidents lasted in the period, about. null for a cron job"),
}));

export const toAvailability = (periods: PeriodAvailability[]): z.infer<typeof availability> => periods.map((p) => ({
  period: p.period, percent: p.availability, dataCovers: p.covers, rounds: p.passed + p.failed, failedRounds: p.failed,
  roundsWithoutResult: p.unknown, incidents: p.incidents, incidentMs: p.incidentMs,
}));
