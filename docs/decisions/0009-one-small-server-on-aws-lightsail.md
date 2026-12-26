# 9. Everything except the probes runs on one small paid server

- **Status:** In production since 25 December 2026. Replaces the hosting choice in the product spec (section 15, D3)

## Context

The spec chose a free Oracle Cloud server with 12 GB of memory. It also called that the biggest risk of the plan: free servers can be unavailable or taken back. The fallback was a small paid server. Kubernetes was ruled out as extra cost and work without a benefit for users.

## Decision

The core runs on one AWS Lightsail server with 2 GB of memory in Frankfurt, with Docker Compose. It holds Postgres, Redis, the API, both schedulers, both evaluators, the notifier and the proxy. Cloudflare serves the website. The probes stay on Lambda.

## Consequences

**Good**

- The Compose files and the deploy script contain nothing specific to Lightsail, and images are built for Intel and Arm. Moving to another server stays possible.
- The server doesn't depend on a free offer.

**Bad**

- The server costs about $12 a month. The spec planned about $1 for everything.
- The server is a single point of failure. The standby replicas are on the same machine.
- Memory is tight. Postgres and Redis need reduced settings. In a local test with 300 monitors, the containers used about 850 MB at most. CPU was the limit in that test, not memory.
- The core and the probes now both depend on AWS.

## Sources

- [Product spec](../PRODUCT_SPEC.md), sections 3, 12.1, 12.3 and 15 (D3); [roadmap](../plans/2026-12-11-keepalive-v2-roadmap.md), section 3
- [Architecture](../ARCHITECTURE.md), status note at the top. Its sections 2 and 8 still describe the Oracle server
- `infra/compose/docker-compose.prod.yml`, `infra/compose/prod.env.example`, `infra/bootstrap/`, `.github/workflows/deploy.yml`

The start date, server size, region, price and CPU result come from the owner's launch notes, which aren't in the repository.
