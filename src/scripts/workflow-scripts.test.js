import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFile, glob, mkdtemp, mkdir, readFile, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'
import { loadEnvironment } from '#config/config.js'

/** @import { TestContext } from 'node:test' */

test('pretty logging is enabled for development watch only', async () => {
  const { scripts } = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'))
  assert.match(scripts['watch:server'], /\s-P\s/)
  for (const name of ['start-api', 'start-worker']) {
    assert.doesNotMatch(scripts[name], /(?:^|\s)(?:-P|--pretty-logs)(?:\s|$)/)
  }
})

/** @param {TestContext} t */
async function fixture (t) {
  const dir = await mkdtemp(join(tmpdir(), 'breadcrum-scripts-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const bin = join(dir, 'bin')
  await mkdir(bin)
  return { dir, bin }
}

/**
 * @param {string} bin
 * @param {string} name
 * @param {string} body
 */
async function stub (bin, name, body) {
  await writeFile(join(bin, name), `#!/bin/sh\nset -eu\n${body}\n`, { mode: 0o755 })
}

/**
 * @param {string} name
 * @param {string} cwd
 * @param {NodeJS.ProcessEnv} env
 */
function runScript (name, cwd, env) {
  return spawnSync('/bin/bash', [fileURLToPath(new URL(name, import.meta.url))], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 10_000,
  })
}

/** @param {TestContext} t */
async function generatorFixture (t) {
  const { dir } = await fixture(t)
  // Copy only the real generator and data-only schema graph, never local env files.
  /** @type {string[]} */
  const pluginEnvSchemas = []
  for await (const file of glob('src/plugins/**/*.env-schema.js', { cwd: new URL('../../', import.meta.url) })) {
    pluginEnvSchemas.push(file)
  }
  const files = [
    'src/scripts/api/generate-default-env.js',
    'src/config/env-schema.js',
    'src/config/role.js',
    'src/config/merge-env-schemas.js',
    ...pluginEnvSchemas,
  ]
  for (const file of files) {
    const destination = join(dir, file)
    await mkdir(dirname(destination), { recursive: true })
    await copyFile(new URL(`../../${file}`, import.meta.url), destination)
  }
  await writeFile(join(dir, 'package.json'), JSON.stringify({
    type: 'module',
    imports: {
      '#config/*': './src/config/*',
      '#plugins/*': './src/plugins/*',
      '#resources/*': './src/resources/*',
    },
  }))
  return dir
}

/**
 * @param {string} dir
 * @param {string} [environment]
 */
function runGenerator (dir, environment = 'development') {
  return spawnSync(process.execPath, [join(dir, 'src/scripts/api/generate-default-env.js')], {
    cwd: join(dir, 'src/scripts/api'),
    env: { ENV: environment },
    encoding: 'utf8',
    timeout: 10_000,
  })
}

test('env generator uses unified defaults and writes only the root env without pinning telemetry roles', async t => {
  const dir = await generatorFixture(t)
  await mkdir(join(dir, 'src', 'scripts', 'api'), { recursive: true })
  await writeFile(join(dir, 'src', 'scripts', '.env'), 'LEGACY_SCRIPT_ENV=preserved\n')
  await writeFile(join(dir, 'src', 'scripts', 'api', '.env'), 'CALLER_ENV=preserved\n')
  const result = runGenerator(dir)
  assert.equal(result.status, 0, result.stderr)

  await assert.rejects(stat(join(dir, 'node_modules')), { code: 'ENOENT' })
  const env = parseEnv(await readFile(join(dir, '.env'), 'utf8'))
  assert.equal(env['HOST'], 'localhost:3000')
  assert.equal(env['LISTEN_HOST'], '0.0.0.0')
  assert.equal(env['SHUTDOWN_TIMEOUT_MS'], '45000')
  assert.equal(env['JOB_DRAIN_TIMEOUT_MS'], '30000')
  assert.equal(env['EPISODE_WORKER_CONCURRENCY'], '2')
  assert.equal(env['METRICS'], '1')
  assert.equal(env['OTEL_SERVICE_NAME'], undefined)
  assert.equal(env['METRICS_PORT'], undefined)
  assert.match(env['COOKIE_SECRET'] ?? '', /^[a-f0-9]{64}$/)
  assert.match(env['JWT_SECRET'] ?? '', /^[a-f0-9]{64}$/)
  assert.notEqual(env['COOKIE_SECRET'], env['JWT_SECRET'])
  assert.equal((await stat(join(dir, '.env'))).mode & 0o777, 0o600)
  assert.equal(await readFile(join(dir, 'src', 'scripts', '.env'), 'utf8'), 'LEGACY_SCRIPT_ENV=preserved\n')
  assert.equal(await readFile(join(dir, 'src', 'scripts', 'api', '.env'), 'utf8'), 'CALLER_ENV=preserved\n')
})

test('env generator preserves an existing root file', async t => {
  const dir = await generatorFixture(t)
  await writeFile(join(dir, '.env'), 'LOCAL_TEST=preserved\n')
  const result = runGenerator(dir)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(await readFile(join(dir, '.env'), 'utf8'), 'LOCAL_TEST=preserved\n')
})

test('env generator preserves an existing root symlink and its target', async t => {
  const dir = await generatorFixture(t)
  const target = join(dir, 'shared.env')
  await writeFile(target, 'LOCAL_TEST=preserved\n')
  await symlink(target, join(dir, '.env'))
  const result = runGenerator(dir)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(await readlink(join(dir, '.env')), target)
  assert.equal(await readFile(target, 'utf8'), 'LOCAL_TEST=preserved\n')
})

test('env generator preserves a dangling root symlink without creating its target', async t => {
  const dir = await generatorFixture(t)
  const target = join(dir, 'missing.env')
  await symlink(target, join(dir, '.env'))
  const result = runGenerator(dir)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(await readlink(join(dir, '.env')), target)
  await assert.rejects(readFile(target), { code: 'ENOENT' })
})

test('env generator does not create an env file in production', async t => {
  const dir = await generatorFixture(t)
  const result = runGenerator(dir, 'production')
  assert.equal(result.status, 0, result.stderr)
  await assert.rejects(readFile(join(dir, '.env')), { code: 'ENOENT' })
})

test('worktree setup and cleanup preserve existing env files and dangling links', async t => {
  const { dir, bin } = await fixture(t)
  const main = join(dir, 'main worktree')
  const target = join(dir, 'new worktree')
  const log = join(dir, 'pnpm.log')
  await mkdir(join(main, 'data', 'geoip'), { recursive: true })
  await mkdir(target)
  await writeFile(join(main, '.env'), 'LOCAL_TEST=main\n')
  await writeFile(join(main, 'data', 'geoip', 'database.mmdb'), 'test database')
  await stub(bin, 'pnpm', 'printf "%s\\n" "$*" >> "$TRACE_FILE"')
  await symlink(process.execPath, join(bin, 'node'))
  const env = {
    PATH: `${bin}:/usr/bin:/bin`,
    TRACE_FILE: log,
    ZED_MAIN_GIT_WORKTREE: main,
    ZED_WORKTREE_ROOT: target,
  }

  await writeFile(join(target, '.env'), 'LOCAL_TEST=preserved\n')
  const first = runScript('setup-worktree.sh', dir, env)
  assert.equal(first.status, 0, first.stderr)
  assert.match(first.stdout, /no new database cloned/)
  assert.equal(await readFile(join(target, 'data', 'geoip', 'database.mmdb'), 'utf8'), 'test database')
  assert.equal(await readFile(log, 'utf8'), 'install --frozen-lockfile\n')
  assert.equal(await readFile(join(target, '.env'), 'utf8'), 'LOCAL_TEST=preserved\n')
  assert.match(runWorktreeDb('drop', target, main).stdout, /no database dropped/)

  await writeFile(join(target, 'data', 'geoip', 'database.mmdb'), 'preserved database')
  const second = runScript('setup-worktree.sh', dir, env)
  assert.equal(second.status, 0, second.stderr)
  assert.equal(await readFile(join(target, '.env'), 'utf8'), 'LOCAL_TEST=preserved\n')
  assert.equal(await readFile(join(target, 'data', 'geoip', 'database.mmdb'), 'utf8'), 'preserved database')

  await rm(join(target, '.env'))
  const missing = join(dir, 'missing.env')
  await symlink(missing, join(target, '.env'))
  const third = runScript('setup-worktree.sh', dir, env)
  assert.equal(third.status, 0, third.stderr)
  assert.equal(await readlink(join(target, '.env')), missing)
  assert.match(runWorktreeDb('drop', target, main).stdout, /no database dropped/)
  await assert.rejects(readFile(missing), { code: 'ENOENT' })
  await rm(join(target, '.env'))
  await symlink(join(main, '.env'), join(target, '.env'))
  const fourth = runScript('setup-worktree.sh', dir, env)
  assert.equal(fourth.status, 0, fourth.stderr)
  assert.equal(await readlink(join(target, '.env')), join(main, '.env'))
  assert.match(runWorktreeDb('drop', target, main).stdout, /no database dropped/)
  assert.equal(await readFile(join(main, '.env'), 'utf8'), 'LOCAL_TEST=main\n')
})

/**
 * @param {'create' | 'drop'} action
 * @param {string} target
 * @param {string} main
 * @param {NodeJS.ProcessEnv} [env]
 */
function runWorktreeDb (action, target, main, env = {}) {
  return spawnSync(process.execPath, [fileURLToPath(new URL('worktree-db.js', import.meta.url)), action, target, main], {
    env,
    encoding: 'utf8',
    timeout: 10_000,
  })
}

test('worktree database setup refuses non-master, remote and production sources', async t => {
  const { dir, bin } = await fixture(t)
  const main = join(dir, 'main')
  const target = join(dir, 'target')
  await mkdir(main)
  await mkdir(target)
  await stub(bin, 'git', 'printf "%s\\n" "$HEAD" master')
  const env = { PATH: bin, HEAD: 'feature' }
  const notMaster = runWorktreeDb('create', target, main, env)
  assert.equal(notMaster.status, 1)
  assert.match(notMaster.stderr, /Check out master/)

  env.HEAD = 'master'
  for (const url of ['postgres://user@db.example/master', 'postgres://user@localhost/master?host=db.example']) {
    await writeFile(join(main, '.env'), `DATABASE_URL=${url}\n`)
    const remote = runWorktreeDb('create', target, main, env)
    assert.equal(remote.status, 1)
    assert.match(remote.stderr, /require a local PostgreSQL URL/)
  }

  await writeFile(join(main, '.env'), 'ENV=production\nDATABASE_URL=postgres://user@localhost/master\n')
  const production = runWorktreeDb('create', target, main, env)
  assert.equal(production.status, 1)
  assert.match(production.stderr, /production configuration/)
  await assert.rejects(stat(join(target, '.env')), { code: 'ENOENT' })

  const mainCleanup = runWorktreeDb('drop', main, main, env)
  assert.equal(mainCleanup.status, 1)
  assert.match(mainCleanup.stderr, /cannot run on the main checkout/)
})

test('linked worktree database commands fail closed and managed settings cannot be overridden', async t => {
  const { dir } = await fixture(t)
  const dotEnvPath = join(dir, '.env')
  const shared = join(dir, 'shared.env')
  const script = fileURLToPath(new URL('migrate.js', import.meta.url))
  const cwd = dir
  await writeFile(join(dir, '.git'), 'gitdir: /unused\n')
  const app = /** @param {NodeJS.ProcessEnv} processEnv */ (processEnv = {}) => loadEnvironment({ dotEnvPath, databaseCommand: 'app', processEnv })
  const migrate = /** @param {NodeJS.ProcessEnv} env */ (env = {}, args = ['--help']) => spawnSync(process.execPath, [script, ...args], { cwd, env, encoding: 'utf8', timeout: 10_000 })

  assert.throws(() => app(), /No explicit DATABASE_URL/)
  assert.match(migrate().stderr, /No explicit PGDATABASE/)
  await writeFile(shared, 'DATABASE_URL=postgres://localhost/shared\nPGDATABASE=shared\n')
  await symlink(shared, dotEnvPath)
  assert.throws(() => app(), /No explicit DATABASE_URL/)
  assert.match(migrate().stderr, /No explicit PGDATABASE/)
  assert.equal(app({ BREADCRUM_ALLOW_SHARED_DATABASE: '1' })['DATABASE_URL'], 'postgres://localhost/shared')
  assert.throws(() => app({ DATABASE_URL: 'postgres://localhost/shared' }), /No explicit DATABASE_URL/)
  assert.match(migrate({ PGDATABASE: 'shared' }).stderr, /No explicit PGDATABASE/)

  await rm(dotEnvPath)
  const name = 'breadcrum_worktree_example'
  const url = `postgres://test@localhost:5432/${name}`
  const managed = `BREADCRUM_WORKTREE_DATABASE=${name}\nDATABASE_URL=${url}\nPGDATABASE=${name}\nPGHOST=localhost\nPGPORT=5432\nPGUSER=test\nPGPASSWORD=\nPGSSLMODE=disable\n`
  await writeFile(dotEnvPath, `${managed}PGHOST=127.0.0.1\n`)
  assert.throws(() => app(), /database settings disagree/)
  assert.match(migrate().stderr, /database settings disagree/)
  await writeFile(dotEnvPath, managed)
  assert.equal(app()['DATABASE_URL'], url)
  assert.throws(() => app({ DATABASE_URL: 'postgres://localhost/shared' }), /Unset DATABASE_URL/)
  assert.throws(() => app({ PGPORT: '5433' }), /Unset PGPORT/)
  assert.match(migrate({ PGDATABASE: 'shared' }).stderr, /Unset PGDATABASE/)
  assert.match(migrate({}, ['--database=shared']).stderr, /Do not override the connection/)
  const help = migrate()
  assert.equal(help.status, 0, help.stderr)
})

test('env linker handles spaced paths and preserves existing links', async t => {
  const { dir, bin } = await fixture(t)
  const main = join(dir, 'main worktree')
  const target = join(dir, 'other worktree')
  await mkdir(main)
  await mkdir(target)
  await writeFile(join(main, '.env'), 'LOCAL_TEST=main\n')
  await stub(bin, 'git', 'printf "worktree %s\\0\\0worktree %s\\0\\0" "$MAIN" "$TARGET"')
  const env = { PATH: bin, MAIN: main, TARGET: target }
  // Only the symlink utility is allowed in addition to the mocked git command.
  await symlink('/bin/ln', join(bin, 'ln'))
  const first = runScript('link-env-files.sh', dir, env)
  assert.equal(first.status, 0, first.stderr)
  assert.equal(await readlink(join(target, '.env')), join(main, '.env'))
  await rm(join(target, '.env'))
  const missing = join(dir, 'missing.env')
  await symlink(missing, join(target, '.env'))
  const second = runScript('link-env-files.sh', dir, env)
  assert.equal(second.status, 0, second.stderr)
  assert.equal(await readlink(join(target, '.env')), missing)
})

/**
 * @param {TestContext} t
 * @param {number} exitCode
 */
async function mockDeployment (t, exitCode, geoipExitCode = 0) {
  const { dir, bin } = await fixture(t)
  const log = join(dir, 'commands.log')
  await stub(bin, 'git', 'printf "test-sha\\n"')
  await stub(bin, 'node', 'printf "node %s\\n" "$*" >> "$TRACE_FILE"\nexit "$GEOIP_EXIT"')
  await stub(bin, 'pnpm', 'test "$SENTRY_FORCE_ENV_TOKEN" = 1 || exit 2\nprintf "pnpm %s\\n" "$*" >> "$TRACE_FILE"')
  await stub(bin, 'flyctl', 'printf "flyctl %s\\n" "$*" >> "$TRACE_FILE"\nexit "$FLY_EXIT"')
  // No inherited PATH, credentials, or real CLI can reach an external service.
  const result = runScript('deploy-with-sentry.sh', dir, {
    PATH: bin,
    TRACE_FILE: log,
    FLY_EXIT: String(exitCode),
    GEOIP_EXIT: String(geoipExitCode),
    SENTRY_AUTH_TOKEN: 'fake-token',
    SENTRY_RELEASE: 'test-release',
    SENTRY_DEPLOY_NAME: 'test-deploy',
    SENTRY_BROWSER_DSN: 'https://public@example.invalid/1',
    SENTRY_API_DSN: 'https://api-only@example.invalid/2',
    SENTRY_WORKER_DSN: 'https://worker-only@example.invalid/3',
  })
  assert.equal(result.status, exitCode, result.stderr)
  const commands = (await readFile(log, 'utf8')).trim().split('\n')
  const geoipUpdates = commands.filter(line => line === 'node src/scripts/api/update-geoip-db.js')
  assert.equal(geoipUpdates.length, 1)
  const geoipUpdate = geoipUpdates[0] ?? ''
  const deploys = commands.filter(line => line.startsWith('flyctl deploy '))
  assert.equal(deploys.length, 1)
  assert.ok(commands.indexOf(geoipUpdate) < commands.indexOf(deploys[0] ?? ''), 'refresh GeoIP before building the image')
  assert.match(deploys[0] ?? '', /--config fly.toml --dockerfile Dockerfile --build-arg SENTRY_RELEASE=test-release/)
  assert.match(deploys[0] ?? '', /--ha=false(?:\s|$)/)
  assert.match(deploys[0] ?? '', /--build-arg SENTRY_BROWSER_DSN=https:\/\/public@example.invalid\/1/)
  assert.doesNotMatch(deploys[0] ?? '', /SENTRY_API_DSN|SENTRY_WORKER_DSN|api-only|worker-only/)
  const flyIndex = commands.indexOf(deploys[0] ?? '')
  assert.equal(commands[0], 'pnpm exec sentry auth status')
  assert.deepEqual(commands.slice(2, flyIndex), [
    'pnpm exec sentry release create breadcrum/test-release --project breadcrum --project bc-worker',
    'pnpm exec sentry release set-commits breadcrum/test-release --auto',
  ])
  return commands.slice(flyIndex + 1)
}

test('deploy helper associates both projects and records success after one deployment', async t => {
  const commands = await mockDeployment(t, 0)
  assert.deepEqual(commands, [
    'pnpm exec sentry release finalize breadcrum/test-release',
    'pnpm exec sentry release deploy breadcrum/test-release production test-deploy',
  ])
})

test('deploy helper does not finalize a failed deployment', async t => {
  const commands = await mockDeployment(t, 1)
  assert.deepEqual(commands, [])
})

test('deploy helper continues with existing GeoIP data if the refresh fails', async t => {
  await mockDeployment(t, 0, 1)
})

test('deploy entrypoint loads .env for the shell helper', async t => {
  const { dir, bin } = await fixture(t)
  const scripts = join(dir, 'src', 'scripts')
  await mkdir(scripts, { recursive: true })
  await copyFile(new URL('./deploy-with-sentry.sh', import.meta.url), join(scripts, 'deploy-with-sentry.sh'))
  await writeFile(join(dir, '.env'), [
    'SENTRY_BROWSER_DSN=https://public@example.invalid/1',
    'SENTRY_RELEASE=env-release',
    'SENTRY_DEPLOY_NAME=env-deploy',
    '',
  ].join('\n'))
  const log = join(dir, 'commands.log')
  await stub(bin, 'git', 'printf "test-sha\\n"')
  await stub(bin, 'node', 'printf "node %s\\n" "$*" >> "$TRACE_FILE"')
  await stub(bin, 'pnpm', 'printf "pnpm %s\\n" "$*" >> "$TRACE_FILE"')
  await stub(bin, 'flyctl', 'printf "flyctl %s\\n" "$*" >> "$TRACE_FILE"')

  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./deploy.js', import.meta.url))], {
    cwd: dir,
    env: { PATH: bin, TRACE_FILE: log },
    encoding: 'utf8',
    timeout: 10_000,
  })
  assert.equal(result.status, 0, result.stderr)
  const commands = (await readFile(log, 'utf8')).trim().split('\n')
  const deploy = commands.find(line => line.startsWith('flyctl deploy ')) ?? ''
  assert.match(deploy, /--build-arg SENTRY_RELEASE=env-release/)
  assert.ok(deploy.includes('--build-arg SENTRY_BROWSER_DSN=https://public@example.invalid/1'))
  assert.ok(commands.includes('pnpm exec sentry release deploy breadcrum/env-release production env-deploy'))
})
