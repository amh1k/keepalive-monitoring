-- migrate:up
-- docs/DATABASE.md section 4.8: slowdown detection compares with the same hour on earlier days.
GRANT SELECT ON latency_1h TO ka_evaluator;

-- migrate:down
-- Forward-only: fix mistakes with a new migration.
