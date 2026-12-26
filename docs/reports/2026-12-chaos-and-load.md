# Chaos and load tests, December 2026

What happens to checks, incidents and alerts when a part of Keepalive fails, and how many monitors the production settings carry.

Everything here was measured on 26 and 27 December 2026 on one laptop, not on the live server. The behaviour (what is lost, repeated or late) should be the same there. Times and sizes are not: a laptop core is faster than a Lightsail vCPU.

## Summary

**When parts fail** (14 cases, 42 runs with 20 monitors):

- No round was missed, no vote was counted twice, no incident was missing or false, and no alert was lost.
- A killed leader was replaced in about 0.2 seconds or less.
- Checks were sent twice after a scheduler failure (up to 27) and a Postgres restart (up to 45). The verdicts don't count them twice, but the monitored sites get an extra request.
- An alert was sent twice when the notifier was killed while sending: 1 or 2 per run, about 60 seconds apart, with the same idempotency key.
- Incidents opened later than the target in two cases: with both evaluators stopped for two minutes (5 of 10 incidents) and with two regions silent for a minute (3 of 10).
- After the alert receiver had failed for two minutes, an alert took up to 157 seconds to arrive, because it waits for its next retry.

LOADSUMMARY

## Chaos tests

### Setup

- The services ran as containers from commit `bc2b97c` (v2 after pull request 22), with two schedulers, two evaluators, one notifier, one API, three probes, Postgres and Redis. The Go services haven't changed since. The probes ran as local containers, not as Lambdas.
- 20 monitors: half checked every 30 seconds, half every 60 seconds. They check a small local server that stands in for 20 sites.
- In every run ten of the sites answer with an error for 180 seconds. 15 seconds into that outage the fault starts. This falls 10 seconds before the scheduler sends its next batch.
- Every case ran three times. The four restarts and kills ran three more times with the fault placed exactly when a batch is sent.
- The clock starts at the fault. Tables show the middle run, and the worst run after a slash where it differs.
- Harness: [`tests/chaos`](../../tests/chaos/run.ts). `npm run chaos:up`, then `npm run chaos:run -- all --repeat 3`.

### Checks and rounds

A round is one check of a monitor from all three regions. In all 42 runs: 0 rounds missed, 0 left open, 0 closed late, 0 votes counted twice.

| Case | Checks sent twice | Rounds with too few votes (Unknown) | Rounds decided by two regions |
|---|---|---|---|
| Nothing broken | 0 | 0 | 0 |
| Scheduler leader killed | 21 / 27 | 0 | 0 |
| Scheduler leader killed at a batch | 6 / 12 | 0 | 0 |
| Evaluator leader killed | 0 | 0 | 0 |
| Evaluator leader killed at a batch | 0 | 0 | 0 |
| Both evaluators stopped for 120 s | 0 | 0 | 0 |
| Redis restarted | 0 | 0 | 0 |
| Redis restarted at a batch | 0 | 0 | 0 |
| Postgres restarted | 27 / 30 | 0 | 0 |
| Postgres restarted at a batch | 36 / 45 | 0 | 0 |
| One region silent for 60 s | 0 | 0 | 20 / 22 |
| Two regions silent for 60 s | 0 | 21 / 24 | 0 |
| Notifier killed while sending | 0 | 0 | 0 |
| Alert receiver fails for 120 s | 0 | 0 | 0 |

A new scheduler leader sends the last batch again, because it can't know which checks the old one had sent (decision D8 in the M2 plan). That is where the repeated checks come from.

### Incidents

Ten incidents are expected in each run. In all 42 runs all ten opened and were resolved, and no other incident opened. The times are from the start of the outage to the opened incident. The target is twice the interval plus 30 seconds: 90 seconds for monitors with a 30-second interval and 150 seconds for the others.

| Case | Half of the incidents opened within | Slowest incident | Over the target, of 10 | Slowest to resolve after the outage |
|---|---|---|---|---|
| Nothing broken | 65 s | 105 s | 0 | 105 s |
| Scheduler leader killed | 55 / 65 s | 105 s | 0 | 105 s |
| Scheduler leader killed at a batch | 55 / 65 s | 105 s | 0 | 105 s |
| Evaluator leader killed | 65 s | 105 s | 0 | 105 s |
| Evaluator leader killed at a batch | 55 s | 105 s | 0 | 105 s |
| Both evaluators stopped for 120 s | 137 s | 137 s | **5** | 105 s |
| Redis restarted | 55 / 65 s | 105 s | 0 | 105 s |
| Redis restarted at a batch | 55 s | 105 s | 0 | 105 s |
| Postgres restarted | 55 s | 105 s | 0 | 105 s |
| Postgres restarted at a batch | 55 s | 105 / 106 s | 0 | 105 s |
| One region silent for 60 s | 68 s | 85 / 105 s | 0 | 85 / 105 s |
| Two regions silent for 60 s | 105 / 125 s | 165 s | **3** | 105 s |
| Notifier killed while sending | 55 / 65 s | 105 s | 0 | 105 s |
| Alert receiver fails for 120 s | 55 s | 105 s | 0 | 105 s |

- With both evaluators stopped, results wait in Redis. After the restart the backlog was gone within 0.9 seconds and every incident opened with it. The spec asks for a 10-minute stop; this test used 2 minutes.
- An Unknown round neither confirms nor clears a failure, so the count waits for the next full round. That is on purpose: it prevents false alerts and costs time.
- The spread between 55 and 65 seconds comes from where in the 20-second batches a monitor's checks fall. It appears without any fault too.

### Alerts

20 alerts are expected in each run: ten when the incidents open and ten when they are resolved. None was lost in 42 runs.

| Case | Alerts sent twice | Slowest alert after it was queued |
|---|---|---|
| Nothing broken | 0 | 0.1 / 0.2 s |
| Scheduler, evaluator, Redis or Postgres (all variants) | 0 | 0.1 / 0.6 s |
| One or two regions silent | 0 | 0.1 / 0.2 s |
| Notifier killed while sending | **1 / 2** | 0.1 / 7.4 s |
| Alert receiver fails for 120 s | 0 | **156 / 157 s** |

- The notifier was killed after the receiver had the alert and before the notifier had recorded it. Its claim on the row ends after 60 seconds and the alert goes out again. Discord and Slack ignore the idempotency key and would show it twice.
- Retries come after 5 seconds, 30 seconds, 2 minutes, 10 minutes and longer. The receiver worked again after 120 seconds, but the waiting alerts only went out at their next retry. After a longer failure the wait can be 10 minutes or more.

### Time to recover

| Case | New leader | First check sent | First round decided |
|---|---|---|---|
| Scheduler leader killed | 0.12 / 0.15 s | 0.13 / 0.16 s | 0.35 / 0.59 s |
| Scheduler leader killed at a batch | 0.15 / 0.21 s | 0.10 / 0.11 s | 0.33 / 0.52 s |
| Evaluator leader killed | 0.10 / 0.14 s | not affected | 10.2 s, the next batch |
| Evaluator leader killed at a batch | 0.18 s | not affected | 0.36 / 0.43 s |
| Redis restarted | no change | not affected | 10.3 s, the next batch |
| Redis restarted at a batch | no change | not affected | 3.8 s |
| Postgres restarted | 2.1 / 3.0 s | 2.0 / 3.0 s | 3.3 / 10.4 s |
| Postgres restarted at a batch | 1.3 / 4.1 s | not affected | 1.2 / 2.5 s |

Postgres itself answered again 0.8 to 2.4 seconds after its restart began, Redis 1.3 to 3.7 seconds. The harness asks who leads every 150 milliseconds, so those times are exact to about that.

### What the runs don't include

- **One run is left out.** In `postgres-restart-20261226-094718` the laptop was asleep for 58 minutes before the fault. Nothing was recorded in that time, by the services or by the harness. Its 1,731 "missed" rounds are the sleep. The fault came 16 seconds after the laptop woke up, and a new leader took 7.7 seconds. The run was repeated.
- **Some runs were disturbed.** In five runs other programs on the laptop pushed the load above 6 on 8 cores, at most 18. They are included. They hold the worst time to a new leader for the first Postgres case (3.0 seconds).
- `docker kill` doesn't trigger Docker's restart policy, so the harness started the killed container again after 30 seconds. A service that crashes by itself is restarted by Docker.

LOADSECTION

## What was not tested

- The live server, its CPU credits, its disk and its network. No load was sent to kalive.dev.
- The loss of the whole server. All replicas are on one machine, so there is no failover for that.
- Lambda: cold starts, its limits and its failures. The probes ran as local containers.
- Real Discord, Slack and email. Alerts went to a local webhook receiver.
- Two faults at the same time, a full disk, a damaged database and a cut network.
- Runs longer than a few minutes per size. Slow memory leaks wouldn't show.
