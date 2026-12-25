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
