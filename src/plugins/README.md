# Application plugins

All Fastify plugins live in this tree and are composed by `src/app.js`.
Cross-area imports use `#plugins/*`; nearby files in the same feature use relative imports.
Environment schema fragments belong beside their owning plugins in data-only `<plugin>.env-schema.js` files, re-exported by the plugin and composed by `src/config/env-schema.js`.
Keep JSDoc type imports in these files; they do not load runtime dependencies.
Schema files are excluded from Fastify plugin autoload and must not import executable plugin modules.

- `shared/` owns configuration, PostgreSQL, Redis, cache, metrics, health, Sentry, and queue producers for every role.
- `api/` owns authentication, static serving, flags, email, and other API-only functionality for `api` and `all`.
- `worker/` registers consumers and cleanup schedules for `worker` and `all`.

The application registers environment configuration first, then shared infrastructure and applicable API plugins.
Health routes follow API plugins so route hooks such as circuit-breaker initialize them correctly.
Queue producers are registered after infrastructure so shutdown drains jobs before closing their dependencies.
Worker registration follows queue setup, and consumers activate at `onReady` only after dependencies and decorators exist.
API-only instances never load the worker plugin tree.

Do not autoload the entire `plugins/` directory at once or duplicate shared plugins under a role.
Keep named Fastify plugin dependencies explicit and preserve their startup and shutdown ordering.
Job processors live under `src/workers/`; API routes and route-scoped hooks live under `src/routes/`.
Fastify CLI owns startup and graceful close, using `src/config/fastify-cli.js` to read `loadRuntimeConfig` for `address`, `port`, and `closeGraceDelay`, with `options: true`.
The single `src/app.js` exports lazy CLI server options from `src/config/server-options.js`.
Telemetry initializes through the Node preload `--import ./src/otel.js` before Fastify loads, not through an autoloaded plugin.
The watch parent skips telemetry, while its application child inherits the preload.
Keep telemetry cleanup coordinated with application shutdown; do not restore a custom `main.js` lifecycle or inspector.
CLI `print-routes` and `print-plugins` use `APP_ROLE=api` without the preload, initialize configured dependencies, and close the app and its pools without starting listeners or exporters.

## PostgreSQL query limits

Migration 037 sets database defaults for new PostgreSQL sessions.
Statements have a 60-second limit, lock waits have a 5-second limit per acquisition, and idle transactions have a 30-second limit.
The database owner must run this migration.
Record any existing database overrides before applying it so they can be restored if needed.

API, worker, maintenance, and pg-boss pools are registered by separate plugins so `APP_ROLE=api`, `APP_ROLE=worker`, and `APP_ROLE=all` always mirror production pool separation.
`src/plugins/api/pg.js` registers `fastify.pg` from `DATABASE_URL` when `APP_ROLE` is `api` or `all`.
`src/plugins/worker/pg.js` registers `fastify.workerPg` from `WORKER_DATABASE_URL` when `APP_ROLE` is `worker` or `all`.
`src/plugins/shared/pg-maintenance.js` registers `fastify.maintenancePg` from `MAINTENANCE_DATABASE_URL` for every role.
`src/plugins/shared/pgboss.js` connects using `PGBOSS_DATABASE_URL` with no fallback to `DATABASE_URL`.
In production (`ENV=production`), `DATABASE_URL`, `WORKER_DATABASE_URL`, `MAINTENANCE_DATABASE_URL`, and `PGBOSS_DATABASE_URL` must be explicitly configured for the active role.

For local development and CI, run `pnpm run provision-dev-db-roles` after `pnpm run migrate` as the database owner (`PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, `PGDATABASE`).
That script provisions `breadcrum_app_dev`, `breadcrum_worker_dev`, `breadcrum_maintenance_dev`, and `breadcrum_pgboss_dev` as non-superuser logins and applies the API role timeouts to `breadcrum_app_dev`.

For a dedicated production API login, run `psql -v api_role=breadcrum_app -f src/scripts/configure-api-db-timeouts.sql` against the application database as a role authorized to configure that login.
This gives API traffic a 10-second statement limit, a 2-second lock wait limit, and a 15-second idle transaction limit.
When using PgBouncer, apply the role defaults to the login it uses on the PostgreSQL side and recycle its server connections.
Verify the three settings with `show` through each actual connection path.
Set a finite `query_wait_timeout` in PgBouncer to cap time spent waiting for a server connection.

Run Fly release migrations through a direct PostgreSQL connection.
Where a backfill or concurrent index build needs longer, use a bounded per-connection `PGOPTIONS` override, for example `PGOPTIONS='-c statement_timeout=900000 -c lock_timeout=15000'`.
Choose a budget from the rehearsal for that release.
If this stack ships first, renumber any pending migrations below 040 before releasing those branches.

## Hashed API keys and one-time account tokens

Migration 038 adds `token_hash` and `token_prefix` columns plus a partial unique index on `auth_tokens`, and hashes any remaining plaintext one-time account tokens in place inside the same transaction.
New API keys are issued as opaque `bc_ak_` bearer tokens with only their SHA-256 digest stored, while existing API JWTs continue validating via `jti`.

## Tenant pools and row-level security

Apply migrations with the database and application table owner.
Use a direct migrator login for the release command.
During the rollout, keep the existing owner pool in service while deploying the transaction-scoped application code.
After migration 039, run `src/scripts/provision-tenant-db-roles.sql` as the database administrator.
Use separate login roles with membership in `breadcrum_app`, `breadcrum_worker`, and `breadcrum_maintenance` for `DATABASE_URL`, `WORKER_DATABASE_URL`, and `MAINTENANCE_DATABASE_URL`, respectively.
`fastify.pg`, `fastify.workerPg`, and `fastify.maintenancePg` keep those pools separated in development, CI, and production.
In local development and CI, `pnpm run provision-dev-db-roles` executes `src/scripts/provision-tenant-db-roles.sql`, assigns those groups to `breadcrum_app_dev`, `breadcrum_worker_dev`, and `breadcrum_maintenance_dev`, and revokes any leftover direct table grants so RLS applies everywhere.
`MAINTENANCE_DATABASE_URL` is required in production and never falls back to `DATABASE_URL`.
These logins must be neither database superusers nor owners of the application tables.
Set the API timeouts on the API login with `src/scripts/configure-api-db-timeouts.sql`.

Give pg-boss its own login in `PGBOSS_DATABASE_URL` and ownership of the dedicated `pgboss_v11` schema.
Because pg-boss runs `create schema if not exists pgboss_v11` on startup, grant `create` on the database to the queue login.
On an existing install, transfer that schema and its objects to the queue login before switching credentials.
On a fresh install, create the schema with the queue login as owner before starting the app.
Grant `alter default privileges for role <pgboss_login> in schema pgboss_v11 grant select on tables to breadcrum_maintenance`, or run the provisioning script again after pg-boss initializes, so the maintenance login can read queue diagnostics.

Tenant SQL uses a transaction-local identity verified by the API or taken from a domain job.
Credential lookups go through narrow functions in `breadcrum_auth` before identity is established.
The API role can update a user's own account fields but has no direct read grant for password hashes or API key digests.
The maintenance pool uses explicit cross-tenant policies on the application tables for admin routes, SNS, and cleanup jobs.
Keep its credentials separate from the API, worker, and queue credentials.

Before cutting over, verify the startup and user journeys through the actual transaction pooler using each restricted login.
Existing owner connections bypass RLS, so verify isolation using the restricted login after recycling the pooler's backend connections.
