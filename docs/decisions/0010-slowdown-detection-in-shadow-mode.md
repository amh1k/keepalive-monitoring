# 10. Slowdown detection runs hidden until it is checked on real traffic

- **Date:** 2026-12-23, when the hidden mode was added (`64e747a`)

## Context

A site can get slower without going down. The first version compared each check with the last 10. The spec replaced that with two running models per monitor and city: EWMA, a moving average that finds single slow checks, and CUSUM, a running sum that finds lasting slowdowns. A planning simulation with invented traffic showed that the spec's rule would raise too many false alarms.

## Decision

The code is stricter than the spec. A lasting slowdown must:

- be at least 1.3 times slower and at least 50 ms slower;
- last at least 10 checks (5 if the time tripled, 20 if only one city checks the site);
- be at least 1.2 times slower than the same hour on earlier days, with two or more such days on record;
- be seen by two cities, if more than one checks the site.

Demo monitors skip the same-hour rule. In production the default is `KA_DETECTION=shadow`. The models run and write logs and metrics. Users see nothing.

## Consequences

**Good**

- The models need little memory and no database query for most checks.
- False alarms can be counted before any user sees one.

**Bad**

- Small slowdowns are missed on purpose, and so are those in a monitor's first two days.
- The feature is built but gives users nothing yet.
- A failover can lose up to about a minute of learning.
- Detection delay and false-alarm rate on real traffic are **unmeasured**.

## Sources

- [Product spec](../PRODUCT_SPEC.md), sections 8.2 and 8.3, which describe the simpler rule; [database schema](../DATABASE.md), section 4.4
- `services/evaluator/internal/evaluator/models.go`, `detection.go` and `models_test.go`
- `infra/compose/docker-compose.prod.yml` (`KA_DETECTION`)

The code comments cite D98, D99 and D106. They come from the M5 plan, which isn't in the repository. Neither is the simulation. The rules themselves are in the files above.
