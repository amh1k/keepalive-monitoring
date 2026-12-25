-- Creates one database login per service and sets its password.
-- Each login is a member of a group role (ka_api, ka_scheduler, ...), which the migrations create
-- with that service's permissions (docs/DATABASE.md section 4.8). Passwords are passed in as psql
-- variables, so they never live in git:
--   psql -v api_pw=... -v scheduler_pw=... -v evaluator_pw=... -v notifier_pw=... -f roles.sql
-- Safe to run any number of times: logins are created only if missing; passwords are (re)set.

-- psql variables don't expand inside DO blocks, so build the CREATE ROLE statements as text
-- and run each one with \gexec.
SELECT format('CREATE ROLE %I LOGIN IN ROLE %I', r.login, r.grp)
FROM (VALUES ('ka_api_svc',       'ka_api'),
             ('ka_scheduler_svc', 'ka_scheduler'),
             ('ka_evaluator_svc', 'ka_evaluator'),
             ('ka_notifier_svc',  'ka_notifier')) AS r(login, grp)
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r.login) \gexec

ALTER ROLE ka_api_svc       PASSWORD :'api_pw';
ALTER ROLE ka_scheduler_svc PASSWORD :'scheduler_pw';
ALTER ROLE ka_evaluator_svc PASSWORD :'evaluator_pw';
ALTER ROLE ka_notifier_svc  PASSWORD :'notifier_pw';
