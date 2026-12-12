# Contributing

## Guidelines

- Patches, ideas and changes welcome.
- Fixes almost always welcome.
- Features sometimes welcome.
  - Please open an issue to discuss the issue prior to spending lots of time on the problem.
  - It may be rejected.
  - If you don't want to wait around for the discussion to commence, and you really want to jump into the implementation work, be prepared for fork if the idea is respectfully declined.
- Stay within the style of the existing code.
- All tests must pass.
- Additional features or code paths should be tested.
- Aim for 100% coverage.
- Questions are welcome, however unless there is a official support contract established between the maintainers and the requester, support is not guaranteed.
- Contributors reserve the right to walk away from this project at any moment with or without notice.

## Local development

Use Node.js 26+ and pnpm 10.34.6, pinned in `package.json` because [Dependabot currently supports pnpm through v10](https://docs.github.com/en/code-security/dependabot/ecosystems-supported-by-dependabot/supported-ecosystems-and-repositories), and run commands from the repository root.
There is one private ESM package and one root lockfile; `pnpm-workspace.yaml` holds dependency patches and install policies, not workspace packages.
Application and browser code live in `src/`, grouped into `src/routes/`, `src/workers/`, `src/resources/`, `src/plugins/`, and `src/client/`; SQL migrations remain in root `migrations/`.

```sh
pnpm install --frozen-lockfile
pnpm run generate-default-env
```

Configure the root `.env` for local PostgreSQL and Redis; the generator preserves existing files and symlinks.
Never use production services or credentials for development or tests.
`pnpm run migrate` loads PostgreSQL connection variables from the root `.env` when present, while CI and Fly provide their own `PG*` environment variables.

```sh
pnpm run migrate
pnpm run watch
```

`pnpm start` also runs the asset watcher and combined API/worker development backend.
`pnpm run watch:server` runs only the backend through Fastify CLI:

```sh
APP_ROLE=all node --import ./src/otel.js node_modules/fastify-cli/cli.js start --config ./src/config/fastify-cli.js --watch -P --ignore-watch='src/client public data .tap' src/app.js
```

`src/app.js` is the single application composition, with startup and graceful close configured through `src/config/fastify-cli.js`.
Use `pnpm run start:api` or `pnpm run start:worker` for non-watching startup with the corresponding `APP_ROLE`, the same telemetry preload, and CLI configuration.
`APP_ROLE` is required and must be `api`, `worker`, or `all`; `--role` is unsupported, and `all` is rejected when either `NODE_ENV` or `ENV` is `production`.
`pnpm run print-routes` and `pnpm run print-plugins` inspect the API through Fastify CLI without listeners or telemetry exporters, but still require valid API configuration, local services, and applicable built assets.

Build `src/client/` into root `public/` with `pnpm run build`, and run checks with `pnpm test`.
Check editor diagnostics before running unit tests; use `node --test --test-reporter=dot path/to/file.test.js` for an individual suite.
Install the Playwright browser once with `pnpm exec playwright install --only-shell chromium` before running `pnpm test`; on Linux, add `--with-deps` if system dependencies are missing.
Run `pnpm run test:playwright` to run the browser tests in `playwright/` against a temporary build served by Fastify with `APP_ROLE=all`.
The suite needs a local PostgreSQL server and `redis-server` on `PATH`.
Set `PLAYWRIGHT_DATABASE_URL` to override `DATABASE_URL` for the browser suite; use a local PostgreSQL role that can create databases.
The suite creates, migrates, and drops its own PostgreSQL database and starts and stops its own Redis instance, without using the development database or Redis.

## Worktree databases

Create new development worktrees from `master` in Zed.
The setup hook clones the local PostgreSQL database configured in the main worktree's `.env` and writes a private `.env` in the new worktree so both the app and `pnpm run migrate` use the clone.
The main checkout must be at the local `master` commit, and its database must already reflect `master` migrations; changing Git branches does not change the database schema.
Use a local PostgreSQL role that owns the source database and can create databases, and stop the main app and any other source database connections before cloning.
Unset shell overrides for `DATABASE_URL` and `PG*` connection settings so the app and migration CLI use the worktree's `.env`.
Existing `.env` files and symlinks are preserved and prevent automatic cloning; if replacing an old shared symlink, unlink it yourself (without touching its target) and rerun **setup worktree**.

Stop the worktree app and run Zed's **clean up worktree database** task before deleting the worktree.
Zed has no worktree removal hook, and plain `git worktree remove` does not drop the database.
From the CLI, run `node src/scripts/worktree-db.js drop <worktree-path> <main-worktree-path>` before removing the worktree.
Keep the generated `.env` and PostgreSQL ownership comment until cleanup is complete.

## Releasing

Changelog and releases are automated with package scripts and GitHub Actions.
To create a release:

- Navigate to the Actions tab in GitHub.
- Select the `npm bump` action.
- Specify a `YYYY.M.D` version, or leave it blank for the workflow's date default.
- The action creates the release commit/tag, changelog, and GitHub release; this private package is not published to npm.
- A successful release now automatically deploys the shared image to both API and worker process groups, so run this action only when the production deployment is authorized.
- An in depth review of the automation is documented here: [bret.io/projects/package-automation](https://bret.io/projects/package-automation/).

For an authorized local release, start with a clean working tree, run `npm version YYYY.M.D` with the intended version, then `pnpm run release` from the repository root.
Deployment is separate: `pnpm run deploy` performs real Sentry and Fly writes and must never be used as a validation command.
Production migrations, secret changes, and the initial worker cutover require separate authorization.
