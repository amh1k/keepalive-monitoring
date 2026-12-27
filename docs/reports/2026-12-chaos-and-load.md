# Chaos and load tests, December 2026

What happens to checks, incidents and alerts when a part of Keepalive fails, and how many monitors the production settings carry.

Everything here was measured on 26 and 27 December 2026 on one laptop, not on the live server. The behaviour (what is lost, repeated or late) should be the same there. Times and sizes are not: a laptop core is faster than a Lightsail vCPU.

## Summary

**When parts fail** (14 cases, 42 runs with 20 monitors):

- No round was missed, no vote was counted twice, no incident was missing or false, and no alert was lost.
- A killed leader was replaced in about 0.2 seconds or less, and in 0.3 seconds with a later change ([why](#a-bug-that-made-the-database-slower-by-the-hour)).
- Checks were sent twice after a scheduler failure (up to 27) and a Postgres restart (up to 45). The verdicts don't count them twice, but the monitored sites get an extra request.
- An alert was sent twice when the notifier was killed while sending: 1 or 2 per run, about 60 seconds apart, with the same idempotency key.
- Incidents opened later than the target in two cases: with both evaluators stopped for two minutes (5 of 10 incidents) and with two regions silent for a minute (3 of 10).
- After the alert receiver had failed for two minutes, an alert took up to 157 seconds to arrive, because it waits for its next retry.

**How many monitors it carries** (100 to 4,000 monitors, production's memory settings, on a laptop):

- With 2 CPUs every limit held up to 4,000 monitors, the largest size tested. 1,000 monitors used 0.19 CPU and 674 MB.
- With 0.4 CPU, the assumed minimum when the server has no CPU credits left, 300 monitors were fine as long as nobody used the dashboard, apart from one slow batch in one of ten runs. 600 were slightly too slow.
- With 0.4 CPU and 20 people on the dashboard, requests failed at every size. Signing in costs the most. At 600 monitors both leaders stepped down and 150 of 3,401 rounds had too few results (Unknown).
- With 300 monitors at 0.4 CPU and visitors, runs of the same version differ more than the versions do: between 0 and 351 failed requests. So the tests don't show whether the changed standby makes this overload better or worse ([details](#three-versions-of-the-standby)).
- The disk is the next limit: about 1,500 monitors would fill 60 GB within a month or so (calculated).
- The tests found two bugs. A waiting standby stopped Postgres from cleaning up, so tables grew by the hour. An evaluator that started while Redis was full never recovered. Both are fixed in the code, not yet on the live server.
- While Redis is full, the limit for wrong passwords is off. That is not fixed.

## Chaos tests

### Setup

- The services ran as containers from commit `bc2b97c` (v2 after pull request 22), with two schedulers, two evaluators, one notifier, one API, three probes, Postgres and Redis. The probes ran as local containers, not as Lambdas.
- 20 monitors: half checked every 30 seconds, half every 60 seconds. They check a small local server that stands in for 20 sites.
- In every run ten of the sites answer with an error for 180 seconds. 15 seconds into that outage the fault starts, 10 seconds before the scheduler sends its next batch. The notifier is killed when an alert is on its way, so later.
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

These runs used the version in which the standby waits for the lock inside Postgres. [Pull request 29](https://github.com/amh1k/keepalive-monitoring/pull/29) changed that to a question every 250 milliseconds. One run of each kind with the change: a new scheduler leader after 0.30 seconds and a new evaluator leader after 0.22 seconds. Nothing was missed, lost or counted twice. 15 checks were sent twice after the scheduler was killed. [Pull request 30](https://github.com/amh1k/keepalive-monitoring/pull/30) then made it one question a second, so a takeover can now take up to about a second longer. The time to a new leader was not measured with that version.

### What the runs don't include

- **One run is left out.** In `postgres-restart-20261226-094718` the laptop was asleep for 58 minutes before the fault. Nothing was recorded in that time, by the services or by the harness. Its 1,731 "missed" rounds are the sleep. The fault came 16 seconds after the laptop woke up, and a new leader took 7.7 seconds. The run was repeated.
- **Some runs were disturbed.** In five runs other programs on the laptop pushed the load above 6 on 8 cores, at most 18. They are included. They hold the worst time to a new leader for the first Postgres case (3.0 seconds).
- `docker kill` doesn't trigger Docker's restart policy, so the harness started the killed container again after 30 seconds. A service that crashes by itself is restarted by Docker.

## Load tests

### Setup

- The production Compose file with production's memory settings. Postgres, Redis, the API, both schedulers, both evaluators and the notifier share 1,460 MB without swap, as on the 2 GB server.
- They share either 2 CPUs, or 0.4 CPU. The launch plan names 0.4 CPU as the guaranteed minimum of the server when its CPU credits are used up. A laptop core is faster than a server vCPU, so the real server reaches each limit earlier.
- Monitors: 10% checked every 30 seconds, 70% every minute, 20% every 5 minutes, each from three regions. 1,000 monitors make 2,820 checks a minute. One small local server stands in for all sites.
- The database held two days of made-up history for 300 monitors before the first run (2.6 million results).
- Each size ran for 6 minutes without visitors and 6 minutes with 20 simulated visitors who open the dashboard's pages. The tables show the part with visitors.
- Limits: the spec's targets for delay (21 seconds), decision (5 seconds) and alert (30 seconds), and our own for the dashboard: 95% of answers within 1 second, no failed request.
- The images were built from commit `bc2b97c`, as in the chaos tests. For the changed standby the Go services were built from commit `aa82ff8` (pull request 29) and `3df350d` (pull request 30). They differ from each other and from the old version only in the code for the leader lock.
- Harness: [`tests/load`](../../tests/load/run.ts). `npm run load:up`, `load:seed`, `load:run`.

### With 2 CPUs

| Monitors | Check sent late by (99%) | Round decided within (99%) | Alert received within (95%) | Dashboard answer within (95%) | CPUs used | Memory needed |
|---|---|---|---|---|---|---|
| 100 | 19.7 s | 0.04 s | 0.1 s | 0.08 s | 0.15 | 669 MB |
| 300 | 19.7 s | 0.08 s | 0.1 s | 0.10 s | 0.18 | 661 MB |
| 600 | 19.8 s | 1.06 s | 0.1 s | 0.11 s | 0.19 | 699 MB |
| 1,000 | 19.8 s | 0.35 s | 0.1 s | 0.07 s | 0.19 | 674 MB |
| 2,000 | 19.8 s | 0.16 s | 0.2 s | 0.06 s | 0.22 | 725 MB |
| 4,000 | 19.8 s | 1.58 s | 0.6 s | 0.14 s | 0.39 | 772 MB |

No limit was broken, no round was missed and no request failed. 4,000 was the largest size tested, so the limit with 2 CPUs is somewhere above it. Checks go out in batches every 20 seconds, which is why the delay is always close to 20 seconds.

### With 0.4 CPU

| Monitors | Run | Round decided within (99%) | Alert received within (95%) | Dashboard answer within (95%) | Failed requests | Signed in by the end, of 20 |
|---|---|---|---|---|---|---|
| 100 | old version, up for 2 hours | 2.3 s | 9.0 s | **6.5 s** | **20 of 1,322** | 20 |
| 300 | old version, up for 2 hours | 3.2 s | 7.3 s | **3.4 s** | **1 of 1,335** | 20 |
| 600 | old version, up for 2 hours | **82.8 s** | **72.1 s** | **15 s** (the visitor gives up) | **343 of 631** | 7 |

These three runs used the old version of the standby. 300 monitors ran nine more times, see [below](#three-versions-of-the-standby).

- Without visitors, 100 and 300 monitors kept every limit, with one exception: in one of the ten runs with 300, a single batch of 50 rounds was decided after 5.1 seconds. The cause is not known. 600 broke the first one: 99% of rounds were decided within 5.4 seconds instead of 5.
- **With 20 visitors the dashboard was too slow at every size**, already at 100 monitors. The number of monitors is not what decides this.
- **Signing in is the weak point.** The API checks a password with bcrypt, which is slow on purpose: a quarter to half a second of a full laptop CPU for each attempt. 20 people signing in within 40 seconds, plus their pages, need more than 0.4 CPU has left. Sign-ins then take longer than 15 seconds, the visitors give up and try again, and the API still works on the old attempts. In the bad runs between 0 and 8 of 20 ever got in.
- **At 600 with visitors both leaders failed their own health check, stepped down, and the standbys took over.** 150 of the 3,401 rounds in that part ended as Unknown: one batch, due 11 seconds before the scheduler stepped down. 300 of its 450 results are missing, two of three per round on average. The scheduler most likely stepped down before it had sent the whole batch; that is inferred from the times, not proven. In the other runs no round was Unknown.
- In all of these runs every round was closed and no alert was lost.
- A series stops at the first size that breaks a limit for checks or alerts. So 1,000 monitors at 0.4 CPU was never run, and with the changed standby neither was 600.

### Three versions of the standby

The standby was changed twice, because of the bug in the next section. The first runs looked as if the change made the overload worse, so all three versions were compared: 300 monitors, 0.4 CPU, 20 visitors, each run from a fresh start.

| Version | Run (27 December, UTC) | Round decided within (99%) | Dashboard answer within (95%) | Failed requests | Signed in by the end, of 20 |
|---|---|---|---|---|---|
| Old: waits inside Postgres | 06:13 | 4.5 s | **7.8 s** | **30 of 1,327** | 20 |
| | 10:38, compared | **10.2 s** | **7.7 s** | **46 of 1,297** | 20 |
| | 13:50, compared | **16.2 s** | **15 s** | **351 of 377** | 0 |
| [Pull request 29](https://github.com/amh1k/keepalive-monitoring/pull/29): asks four times a second | 05:53 | **8.5 s** | **15 s** | **282 of 595** | 5 |
| | 06:44 | **8.9 s** | **15 s** | **305 of 661** | 6 |
| | 10:55, compared | **7.0 s** | **15 s** | **221 of 745** | 8 |
| | 13:33, compared | 0.9 s | **1.4 s** | 0 of 1,349 | 20 |
| [Pull request 30](https://github.com/amh1k/keepalive-monitoring/pull/30): asks once a second | 12:58, compared | **15.6 s** | **15 s** | **310 of 527** | 3 |
| | 13:16, compared | 3.5 s | **7.6 s** | **19 of 1,354** | 20 |

- **No version is shown to be better or worse.** In the six runs of the comparison, every version had one run in which everybody signed in and one in which most didn't. Two runs of the same version differ more than the versions do.
- **A run goes one of two ways.** Either all 20 visitors get in and failures stop within two minutes, or sign-ins keep failing for the whole six minutes. In the bad runs the API used 0.24 to 0.28 CPU, in the good ones 0.08 to 0.14. The likely reason is the password checks: attempts that have been given up still cost CPU, and that slows down the next ones.
- **The first runs did look worse for the changed standby**, and an earlier version of this report said that only those broke the 5-second limit. That is no longer true: the old version broke it in both later runs. Over all runs from a fresh start, sign-in got stuck in 1 of 3 runs of the old version, 3 of 4 with pull request 29 and 1 of 2 with pull request 30. That is too few to tell a difference from chance.
- **This doesn't prove that the versions are equal.** Two runs each can't rule out that one of them gets stuck more often. That would take many more runs.
- Without visitors, a waiting standby used no measurable CPU in the old version, 0.004 to 0.007 with pull request 29 and 0.001 to 0.002 with pull request 30.
- The six runs were not made in one sitting. The order was old, 29, 30, 30, 29, old. The laptop shut down at 11:13 during the third run. That run was aborted before it measured anything, and it was repeated. A first restart at 12:53 failed: the check of the CPU limit saw only 0.24 of 0.4 CPU in use and refused to go on, probably because the test container started slowly after the boot. The last four runs began at 12:58. They ran on a freshly started machine, the first two didn't.

### A bug that made the database slower by the hour

Something got slower with time that should not have. With 300 monitors, 0.4 CPU and no visitors, closing the rounds of a batch took 413 ms per call when the old version had been running for about two hours. The same version took 18 ms after a fresh start.

The cause was the standby of the scheduler and of the evaluator. Both waited for the leader's lock inside a Postgres statement, `SELECT pg_advisory_lock(...)`. A running statement keeps its snapshot open. Postgres then can't remove any row that died after the wait began, in any table, for as long as the standby waits.

- `monitor_state` changes with every round. It had grown to 343 MB for 4,000 monitors.
- The index of open rounds holds a few hundred entries when it is clean. In a check after 37 minutes, finding out that no round was open read 4,595 pages.
- Autovacuum ran 219 times in those 37 minutes and could not clean up.

Production had the same fault. On 27 December at 05:12 UTC both standbys had been waiting for 12 hours and 54 minutes. `monitor_state` held 23 live and 1,873 dead rows in 12 MB, after about 13,800 autovacuum runs. With 6 monitors nobody noticed.

The fix is in [pull request 29](https://github.com/amh1k/keepalive-monitoring/pull/29): the standby asks for the lock and holds nothing between two questions. In the version measured here it asked every 250 ms. Since [pull request 30](https://github.com/amh1k/keepalive-monitoring/pull/30) it asks once a second.

| 300 monitors, 0.4 CPU, without visitors | Closing the rounds of a batch | Saving the monitors' state | CPUs used by Postgres |
|---|---|---|---|
| Old version, running for about 2 hours | 413 ms | 87 ms | 0.074 |
| Old version, freshly started | 18 ms | 5 ms | 0.028 |
| With the fix, freshly started | 13 ms | 10 ms | 0.033 |
| With the fix, freshly started, second run | 55 ms | 16 ms | 0.037 |

- **The table doesn't compare before and after the fix.** The large difference is between the old version after hours and the old version after a fresh start. A fresh start makes the old version fast again, because the waiting statements end with it. It became slow only with time.
- What is shown for the fix: the standbys keep no snapshot open, and vacuum works. After the two runs with the fix `monitor_state` had 816 and 493 dead rows. Finding the open rounds read 38 pages after the first and 71 after the second, when the newest part of `rounds` held 4,119 dead rows. Vacuum makes the space usable again but doesn't give it back: the `monitor_state` file stayed at 317 MB. A run of several hours with the fix was not made.
- In the six later runs from a fresh start, closing the rounds took 32 and 37 ms with the old version, 10 and 23 ms with pull request 29, and 8 and 45 ms with pull request 30.
- A part of the 413 ms can have another cause. The series before it had written many more rounds on the same day.

### Why some dashboard pages were slow

At 600 monitors and 0.4 CPU, the query behind the latency chart took 32.6 seconds on average (10 calls) and the query for the newest result per region 9.1 seconds (35 calls). With 2 CPUs and 4,000 monitors the same queries took 0.27 and 0.09 seconds.

Each query was then run alone, with everything else paused, for monitors with a full day of history. The table shows the middle of five calls.

| Query | Pages read | From memory, 2 CPUs / 0.4 CPU | From disk, 2 CPUs / 0.4 CPU |
|---|---|---|---|
| Latency chart, 24 hours | about 1,600 (13 MB) | 8 / 8 ms | 565 / 732 ms |
| Newest result per region | about 1,120 (9 MB) | 14 / 19 ms | 280 / 346 ms |
| The same result with `LIMIT 1` per region | 12 | 0.2 / 0.2 ms | 1.4 / 1.4 ms |

What follows from this:

- **Each query reads far more than it needs.** Rows are stored in the order of time. A monitor's day is spread over more than a thousand pages, and each page holds mostly other monitors. The newest-result query reads the whole day to return three rows.
- **The CPU limit multiplies it.** One query alone is hardly slower with 0.4 CPU. With 20 visitors, many of them wait for the same 0.4 CPU, and the time spent waiting counts as reading time. In the 600 run the whole database read 480 MB from disk in 6 minutes, so the laptop's disk was not the limit.
- **Memory adds to it.** The 1,460 MB were full of cached pages, so pages were dropped and read again.
- **No index is missing.** Both queries use one. Compression had not started, because the data was younger than 3 days. The made-up history is stored by time like real results, so the way it was loaded doesn't explain it.
- **The vacuum bug is not the explanation.** Freshly started, with and without the fix, these queries were slow under load too.

What a user sees: with CPU credits left, nothing, up to 4,000 monitors in this test. Without credits and with 20 people on the dashboard, a monitor's page took 3 seconds in the middle and 15 at worst with 100 monitors, and in the worst run with 300 monitors 351 of 377 requests ended without an answer. Checks and alerts went on, later than they should.

Suggestions, not done here:

1. Read the newest result with `LIMIT 1` per region. That is one small query change in `apps/api/src/monitors/service.ts`.
2. Compress `latency_1m`, grouped by monitor. Tried on the test database: the chart's query then read 76 pages instead of about 1,600 and took 2 ms from memory instead of 8.
3. Limit how many passwords the API checks at once, and stop when the browser has given up.

### Disk

Calculated from the number of checks and the measured size of a row, about 250 bytes with indexes in both tables. 1 MB is 1,000,000 bytes.

| Monitors | Results a day | Rounds a day |
|---|---|---|
| 100 | 102 MB | 34 MB |
| 300 | 305 MB | 102 MB |
| 1,000 | 1,015 MB | 338 MB |
| 4,000 | 4,061 MB | 1,354 MB |

- After 3 days a day of data is compressed. For a day of the made-up history, results went from 320 to 19 MB and rounds from 104 to 6 MB, about 17 times smaller. Real data varies more and will compress less.
- **`latency_1m` is the largest table in the long run.** It holds one row per monitor, region and minute, about 208 bytes each, for 30 days, and it is not compressed. The sizing in [DATABASE.md](../DATABASE.md) left it out. Compressed by monitor, 3.1 million rows of it went from 641 to 39 MB in a trial.
- Calculated for 1,000 monitors after a month: about 5 GB of recent results and rounds, 2 GB compressed, and 23 GB of `latency_1m`. That table is deleted in pieces of 10 days, so it can reach 30 GB before the oldest piece goes. A disk of 60 GB, the size AWS lists for this server, would be full at roughly 1,500 monitors.

### When Redis is full

Both evaluators were stopped while the checks went on. Results then wait in Redis.

- One result needs 280 bytes. The 128 MB of production are full after 9.4 hours with 300 monitors and after 2.8 hours with 1,000. The scheduler has its own limit of 800,000 results, but Redis is full long before that.
- To see a full Redis within minutes, the test lowered its limit to 6 MB. While Redis was full:
  - Checks went on, but their results were lost, apart from the last 10,000 that the scheduler keeps. 12,222 of 21,750 rounds have no result.
  - Pages, sign-in and test alerts worked.
  - Live updates did not open.
  - **The limit for wrong passwords was off.** 25 of 25 guesses were answered. Normally the eleventh is refused.
- **The evaluators did not recover.** They were started again and waited for 10 minutes. On start they create their reading group in Redis, a full Redis refuses that even if the group exists, and they tried again for ever. They were needed to make room. After Redis got more memory, they worked through the backlog.
- This is fixed together with this report: the evaluator now continues when the group exists. A test covers it, and a real full Redis was checked by hand: it refuses to create the group but allows reading, confirming and trimming. The whole outage was not repeated with the fix.
- One gap is left, found by reading the code and not tested: a result the evaluator can't read is moved to a second stream. A full Redis refuses that too, and the evaluator tries again until there is room.

### What the load runs don't include

- Another agent edited files and ran single tests on the same laptop. The machine used 0.5 to 2 of its 8 cores on average during the runs, the test itself included.
- Caddy, the metrics collector and the demo target didn't run. The notifier ran in development mode, because production mode refuses a local receiver.
- Statement times were recorded in Postgres, which costs a little CPU.
- Every case ran once, except 300 monitors at 0.4 CPU, which ran ten times in three versions. Small differences between two rows mean nothing, and the runs with visitors at 0.4 CPU vary a lot.
- Before all but the first run from a fresh start (05:53), `latency_1m` had been compressed for a trial, unpacked and put back in the order of time. The chart's query then read 1,455 pages instead of 1,500 to 1,630.
- The raw result files are not in the repository.

## What was not tested

- The live server, its CPU credits, its disk and its network. No load was sent to kalive.dev.
- The loss of the whole server. All replicas are on one machine, so there is no failover for that.
- Lambda: cold starts, its limits and its failures. The probes ran as local containers.
- Real Discord, Slack and email. Alerts went to a local webhook receiver.
- Two faults at the same time, a full disk, a damaged database and a cut network.
- Runs longer than a few minutes per size. Slow memory leaks wouldn't show.
