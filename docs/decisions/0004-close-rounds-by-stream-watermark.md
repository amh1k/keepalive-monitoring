# 4. A marker in the stream closes rounds, not the clock

- **Date:** 2026-12-10, when the marker was added to the spec

## Context

A round can't wait forever for a region that doesn't answer, so it has a deadline. The simple rule is to compare the deadline with the current time. That goes wrong after a restart or a Redis outage: the evaluator reads old results late, and votes that arrived on time would look missing.

## Decision

The scheduler stamps each result with the time it arrived. Every second it also appends a marker with a time T. The marker means that every result received before T is already in the stream.

The evaluator reads strictly in stream order. It closes a round when every region has settled, or when it reads a marker later than the deadline. It never uses its own clock for this.

## Consequences

**Good**

- A backlog gives the same verdicts as live processing. `TestBacklogGivesTheSameVerdictsAsLiveProcessing` checks this.
- Deadlines, arrival times and markers all come from the scheduler, so a probe's clock has no effect on closing rounds.

**Bad**

- The order must hold. The scheduler stamps and queues results under one lock (D12). A failed batch is retried before anything newer is read (D1), so one bad batch delays all monitors.
- An entry that keeps failing is moved to a separate stream, `ka:results:dead` (D18). Its vote is then missing.
- Without a scheduler there are no markers, and incomplete rounds stay open.
- A round with a lost result closes only after its deadline, 40 seconds after a normal dispatch.

## Sources

- [Product spec](../PRODUCT_SPEC.md), sections 6.5.2, 6.6 and 8.1; [M2 plan](../../M2-PIPELINE-PLAN.md), D1, D12 and D18
- `services/scheduler/internal/scheduler/publisher.go` and `dispatch.go`
- `services/evaluator/internal/evaluator/rounds.go`, `service.go` and `rounds_test.go`
