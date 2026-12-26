// The faults. Each starts at faultAfterS (15 s) after the outage began, unless it says otherwise.
import type { Service } from "./stack.ts";
import type { Hook, LockKind } from "./types.ts";

/** What a scenario may do. Every change it makes is undone by the runner if the run is cut short. */
export type Fault = {
  /**
   * Marks the moment the fault struck and the one its removal began, both just before the command that does it.
   * A database's restart counts as removed when it answers again. A killed leader's return as a standby removes
   * nothing anybody waits for, so it isn't marked.
   */
  struck(at?: number): void;
  removed(at?: number): void;
  sleep(seconds: number): Promise<void>;
  leader(kind: LockKind): Service;
  kill(s: Service): Promise<void>;
  stop(...s: Service[]): Promise<void>;
  start(...s: Service[]): Promise<void>;
  restart(s: Service): Promise<void>;
  pause(...s: Service[]): Promise<void>;
  unpause(...s: Service[]): Promise<void>;
  /** Waits until the service accepts commands again. */
  answering(s: "db" | "redis"): Promise<void>;
  receiverFails(on: boolean): Promise<void>;
  receiverDelay(ms: number): Promise<void>;
  /** The first DOWN alert to arrive at the receiver. */
  firstAlert(): Promise<Hook>;
};

export type Scenario = { name: string; about: string; run(f: Fault): Promise<void> };

const RESTART_AFTER_S = 30;
const STOPPED_S = 120;
const SILENT_S = 60;
const RECEIVER_DOWN_S = 120;
const NOTIFIER_RESTART_S = 5;
/** Under the notifier's 10 s send timeout, and long enough for docker kill to land in it. */
const ANSWER_DELAY_MS = 5_000;

const killLeader = (kind: LockKind): Scenario["run"] => async (f) => {
  const leader = f.leader(kind);
  f.struck();
  await f.kill(leader);
  await f.sleep(RESTART_AFTER_S);
  await f.start(leader);
};

const silence = (...probes: Service[]): Scenario["run"] => async (f) => {
  f.struck();
  await f.pause(...probes);
  await f.sleep(SILENT_S);
  f.removed();
  await f.unpause(...probes);
};

const restart = (s: "db" | "redis"): Scenario["run"] => async (f) => {
  f.struck();
  await f.restart(s);
  await f.answering(s);
  f.removed();
};

export const SCENARIOS: Scenario[] = [
  { name: "baseline", about: "No fault; the same moment is marked so that the recovery numbers can be compared.", run: async (f) => f.struck() },
  { name: "scheduler-leader-kill", about: `SIGKILL the leading scheduler; it comes back as a standby after ${RESTART_AFTER_S} s.`, run: killLeader("scheduler") },
  { name: "evaluator-leader-kill", about: `SIGKILL the leading evaluator; it comes back as a standby after ${RESTART_AFTER_S} s.`, run: killLeader("evaluator") },
  {
    name: "evaluators-stopped", about: `docker stop both evaluators for ${STOPPED_S} s.`,
    run: async (f) => {
      f.struck();
      await f.stop("evaluator-a", "evaluator-b");
      await f.sleep(STOPPED_S);
      f.removed();
      await f.start("evaluator-a", "evaluator-b");
    },
  },
  { name: "redis-restart", about: "docker restart Redis; removed when it answers PING.", run: restart("redis") },
  { name: "postgres-restart", about: "docker restart Postgres; removed when it answers a query.", run: restart("db") },
  { name: "one-region-silent", about: `docker pause one probe (sin) for ${SILENT_S} s: connections open, nothing answers.`, run: silence("probe-sin") },
  { name: "two-regions-silent", about: `docker pause two probes (iad, sin) for ${SILENT_S} s.`, run: silence("probe-iad", "probe-sin") },
  {
    name: "notifier-kill",
    about: `The receiver answers ${ANSWER_DELAY_MS / 1000} s late. SIGKILL the notifier when the first DOWN has arrived, so before it is recorded as sent; start it ${NOTIFIER_RESTART_S} s later. The fault's moment is that arrival.`,
    run: async (f) => {
      await f.receiverDelay(ANSWER_DELAY_MS);
      await f.firstAlert();
      f.struck();
      await f.kill("notifier");
      await f.receiverDelay(0);
      await f.sleep(NOTIFIER_RESTART_S);
      f.removed();
      await f.start("notifier");
    },
  },
  {
    name: "receiver-errors", about: `The alert receiver answers 500 for ${RECEIVER_DOWN_S} s.`,
    run: async (f) => {
      f.struck();
      await f.receiverFails(true);
      await f.sleep(RECEIVER_DOWN_S);
      f.removed();
      await f.receiverFails(false);
    },
  },
];
