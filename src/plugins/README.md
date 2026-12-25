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

Migration 047 sets database defaults for new PostgreSQL sessions.
Statements have a 60-second limit, lock waits have a 5-second limit per acquisition, and idle transactions have a 30-second limit.
The database owner must run this migration.
Record any existing database overrides before applying it so they can be restored if needed.

For a dedicated API login, run `psql -v api_role=breadcrum_app -f src/scripts/configure-api-db-timeouts.sql` against the application database as a role authorized to configure that login.
This gives API traffic a 10-second statement limit, a 2-second lock wait limit, and a 15-second idle transaction limit.
Set `DATABASE_URL` to that login, `WORKER_DATABASE_URL` to the worker login, and `PGBOSS_DATABASE_URL` to the queue login.
Reuse the existing credentials where workload-specific limits are unnecessary.
The worker and queue URLs fall back to `DATABASE_URL`; all three URLs must target the same application database.
When using PgBouncer, apply the role defaults to the login it uses on the PostgreSQL side and recycle its server connections.
Verify the three settings with `show` through each actual connection path.
Set a finite `query_wait_timeout` in PgBouncer to cap time spent waiting for a server connection.

Run Fly release migrations through a direct PostgreSQL connection.
Where a backfill or concurrent index build needs longer, use a bounded per-connection `PGOPTIONS` override, for example `PGOPTIONS='-c statement_timeout=900000 -c lock_timeout=15000'`.
Choose a budget from the rehearsal for that release.
If this stack ships first, renumber any pending migrations below 049 before releasing those branches.

## Tenant pools and row-level security

Apply migrations with the database and application table owner.
Use a direct migrator login for the release command.
During the rollout, keep the existing owner pool in service while deploying the transaction-scoped application code.
After migration 051, run `src/scripts/provision-tenant-db-roles.sql` as the database administrator.
Use separate login roles with membership in `breadcrum_app`, `breadcrum_worker`, and `breadcrum_maintenance` for `DATABASE_URL`, `WORKER_DATABASE_URL`, and `MAINTENANCE_DATABASE_URL`, respectively.
These logins must be neither database superusers nor owners of the application tables.
Set the API timeouts on the API login with `src/scripts/configure-api-db-timeouts.sql`.

Give pg-boss its own login in `PGBOSS_DATABASE_URL` and ownership of the dedicated `pgboss` schema.
On an existing install, transfer that schema and its objects to the queue login before switching credentials.
On a fresh install, create the schema with the queue login as owner before starting the app.
Run the provisioning script again after pg-boss initializes to grant the maintenance login read access to queue diagnostics.

Tenant SQL uses a transaction-local identity verified by the API or taken from a domain job.
Credential lookups go through narrow functions in `breadcrum_auth` before identity is established.
The API role can update a user's own account fields but has no direct read grant for password hashes or API key digests.
The maintenance pool uses explicit cross-tenant policies on the application tables for admin routes, SNS, and cleanup jobs.
Keep its credentials separate from the API, worker, and queue credentials.

Before cutting over, verify the startup and user journeys through the actual transaction pooler using each restricted login.
Existing owner connections bypass RLS, so verify isolation using the restricted login after recycling the pooler's backend connections.

## Bookmark and archive sharing

After migration 053, run `src/scripts/provision-sharing-db-role.sql` as the database administrator.
The read projections then run as a non-login role with access only to fields that recipients may see.
Keep the projection role separate from application and worker login memberships.
The API role reads owned rows directly and manages grants inside the owner's tenant context.
A bookmark grant can explicitly include its saved archives, and a separate archive grant exposes only that archive.
Shared archive views use extracted text to avoid rendering another account's stored markup.
Recipients see read-only details and can browse grants from **Shared with me**.
Owned lists and search continue to use owner filters.
