// What a connected app's change, and its undo, adds to the transaction of a service function. The website's own
// changes pass none of this.
import type { Prisma } from "../../generated/prisma/client.js";
import type { MonitorRow } from "../monitors/views.js";
import type { Patch, ScheduleRow } from "./settings.js";

export type Tx = Prisma.TransactionClient;

/** monitors.set_by_app and heartbeats.set_by_app: a column, and the id of the app's change that wrote it last. */
export type Marks = Record<string, string>;

/** A monitor as it is before the change, its rows locked. `heartbeat` is null unless it is a cron job. */
export type Before = { monitor: MonitorRow & { set_by_app: Marks }; heartbeat: (ScheduleRow & { set_by_app: Marks }) | null };

type Work = {
  /** Many can wait for one user's row: longer than Prisma's defaults. */
  options: { maxWait: number; timeout: number };
  /** The first statements of the transaction: the locks of the user and the connection come before the monitor's. */
  begin(tx: Tx): Promise<void>;
};

export type CreateWork = Work & {
  /** After the insert. Answers the marks of the new monitor. */
  created(tx: Tx, row: MonitorRow): Promise<Marks>;
};

export type UpdateWork = Work & {
  /** False: the target's DNS isn't looked up. */
  dns: boolean;
  /** Throws when this monitor can't be changed like that. Runs before anything leaves the server, and again with the locked row. */
  check(row: MonitorRow, patch: Patch): void;
  /** Before the write, which then stores these marks in the same statement. Null: nothing would change, so nothing is written. */
  record(tx: Tx, before: Before, patch: Patch): Promise<{ monitor: Marks; heartbeat: Marks } | null>;
};

export type AckWork = Work & {
  /** Only when this call acknowledged it. */
  acknowledged(tx: Tx, monitorId: string, incidentId: string): Promise<void>;
};
