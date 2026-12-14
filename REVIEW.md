# Review guide

Read by the Claude reviewer on every review (`.github/workflows/claude-review.yml`), and useful for
human reviewers too. The product is described in `docs/PRODUCT_SPEC.md`, the database in
`docs/DATABASE.md`.

## What matters here (flag as Important)

- **Tenant isolation.** Every query on user data is scoped to the account. Data leaking between
  accounts is the worst bug this project can ship.
- **Idempotent writes.** Results can arrive twice (retries, leader failover, stream redelivery).
  Writes must use `ON CONFLICT` or an equivalent, never assume "exactly once".
- **One leader.** Work inside a scheduler or evaluator `lead` function must stop when its context
  is cancelled, and pass that context to every database, Redis and HTTP call.
- **Contracts.** Never renumber or reuse a protobuf field; a removed field is `reserved`. Pub/sub
  consumers ignore unknown fields.
- **Migrations.** Never edit a migration that is already merged; add a new one.
- **Secrets.** Never logged, never returned by the API; monitor headers stay encrypted at rest.
- **Probe safety.** No check may reach private, loopback, link-local or cloud metadata addresses.
- **Tests.** Risky logic (quorum verdicts, scheduling, incident open/resolve, auth) comes with
  tests that would fail if it broke.

## Skip

- Generated code: `pkg/kapb/*.pb.go`, `apps/api/src/gen/`, `apps/api/generated/`.
- `package-lock.json`, `go.sum`.
- Wording in docs, unless it now states something false.

## How to report

- Every finding names a file and line and says what goes wrong: which input or state leads to
  which wrong result.
- Tag each finding **Important** (a bug this PR adds or makes worse), **Nit** (minor), or
  **Pre-existing** (a bug the PR didn't introduce).
- At most 3 nits. No style or formatting comments: CI checks those.
- Start the summary with the number of findings. If nothing needs fixing, say so plainly.
