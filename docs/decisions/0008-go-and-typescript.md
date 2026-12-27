# 8. Go runs the checks, TypeScript runs what users touch

- **Status:** Decided (product spec, section 15, D4)
- **Date:** 2026-12-08, first version of the spec

## Context

The first version was written in TypeScript and already had accounts, validation and a React site. The new pipeline needs timers, many requests in parallel and the time of each step of a request. The options were TypeScript only, or Go and TypeScript.

## Decision

- **Go:** the scheduler, evaluator, probe and demo target.
- **TypeScript:** the API, website and notifier.

Protocol Buffers define the messages between the two languages. The generated code is committed.

The notifier is part of the API package. It shares encryption, address checks and link signing with the API (D48).

## Consequences

**Good**

- Go's `net/http/httptrace` reports DNS, connect, TLS and first-byte times directly.
- Each Go service is one binary, and the same probe runs on Lambda and on a laptop.
- The existing TypeScript code could be extended.

**Bad**

- There are two toolchains, two sets of dependencies and two test setups.
- Some rules exist twice: the block on private addresses, the encryption format and the alert message format. Shared test files check that both sides agree, but every change is made twice.
- Message formats are harder to change. CI rejects a change that would break the previous version.

## Sources

- [Product spec](../PRODUCT_SPEC.md), sections 6.2, 6.3, 6.11 and 15 (D4); [M4 plan](../../M4-PLAN.md), D48
- `pkg/checks/http.go`, `pkg/checks/guard.go` and `apps/api/src/lib/ssrf.ts`
- `pkg/secrets/secrets.go` and `apps/api/src/lib/secrets.ts`
- `pkg/checks/testdata/`, `pkg/secrets/testdata/`, `proto/testdata/`
- `buf.gen.yaml`, `.github/workflows/ci.yml`

The spec expects lower memory use and fast Lambda starts from Go. No comparison was measured.
