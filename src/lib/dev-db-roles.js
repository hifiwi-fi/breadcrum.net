import { escapeIdentifier, escapeLiteral } from 'pg'

/** @import { Client } from 'pg' */

export const DEV_DB_PASSWORD = 'breadcrum_dev'

export const DEV_DB_ROLES = /** @type {const} */ ({
  app: 'breadcrum_app_dev',
  worker: 'breadcrum_worker_dev',
  maintenance: 'breadcrum_maintenance_dev',
  pgboss: 'breadcrum_pgboss_dev',
})

/**
 * Build role-specific PostgreSQL URLs targeting the same database as `baseUrl`.
 * @param {string | URL} baseUrl
 */
export function devRoleUrls (baseUrl) {
  const base = new URL(String(baseUrl))
  /** @param {string} user */
  const forRole = user => {
    const url = new URL(base)
    url.username = user
    url.password = DEV_DB_PASSWORD
    return url.toString()
  }
  return {
    ownerDatabaseUrl: base.toString(),
    databaseUrl: forRole(DEV_DB_ROLES.app),
    workerDatabaseUrl: forRole(DEV_DB_ROLES.worker),
    maintenanceDatabaseUrl: forRole(DEV_DB_ROLES.maintenance),
    pgbossDatabaseUrl: forRole(DEV_DB_ROLES.pgboss),
  }
}

/**
 * Build an owner/migrator PostgreSQL URL from libpq `PG*` environment settings.
 * @param {NodeJS.ProcessEnv} env
 * @param {string} [databaseOverride]
 * @returns {URL}
 */
export function ownerDatabaseUrlFromEnv (env, databaseOverride) {
  const host = env['PGHOST'] || 'localhost'
  const port = env['PGPORT'] || '5432'
  const user = env['PGUSER'] || 'postgres'
  const password = env['PGPASSWORD'] ?? ''
  const database = databaseOverride ?? (env['PGDATABASE'] || 'breadcrum')
  const url = new URL('postgres://localhost')
  url.hostname = host
  url.port = port
  url.username = encodeURIComponent(user)
  if (password) url.password = encodeURIComponent(password)
  url.pathname = `/${encodeURIComponent(database)}`
  return url
}

/**
 * Idempotently provision matching non-superuser development/CI database logins
 * and apply role-specific timeouts and schema ownership.
 * Must be called with an owner/superuser connection to `databaseName`.
 * @param {Client} client
 * @param {object} options
 * @param {string} options.databaseName
 */
export async function provisionDevDatabaseRoles (client, { databaseName }) {
  const passwordLiteral = escapeLiteral(DEV_DB_PASSWORD)
  for (const role of Object.values(DEV_DB_ROLES)) {
    const exists = await client.query('select 1 from pg_roles where rolname = $1', [role])
    if (exists.rowCount === 0) {
      await client.query(`create role ${escapeIdentifier(role)} login nosuperuser nobypassrls nocreatedb nocreaterole password ${passwordLiteral}`)
    }
  }

  const dbIdent = escapeIdentifier(databaseName)
  const appIdent = escapeIdentifier(DEV_DB_ROLES.app)
  const workerIdent = escapeIdentifier(DEV_DB_ROLES.worker)
  const maintenanceIdent = escapeIdentifier(DEV_DB_ROLES.maintenance)
  const pgbossIdent = escapeIdentifier(DEV_DB_ROLES.pgboss)

  await client.query(`grant connect on database ${dbIdent} to ${appIdent}, ${workerIdent}, ${maintenanceIdent}, ${pgbossIdent}`)
  // pg-boss runs `create schema if not exists pgboss` on startup, which requires database CREATE privilege.
  await client.query(`grant create on database ${dbIdent} to ${pgbossIdent}`)
  await client.query(`grant usage on schema public to ${appIdent}, ${workerIdent}, ${maintenanceIdent}`)
  await client.query(`grant select, insert, update, delete on all tables in schema public to ${appIdent}, ${workerIdent}, ${maintenanceIdent}`)
  await client.query(`grant usage, select on all sequences in schema public to ${appIdent}, ${workerIdent}, ${maintenanceIdent}`)
  await client.query(`alter default privileges in schema public grant select, insert, update, delete on tables to ${appIdent}, ${workerIdent}, ${maintenanceIdent}`)
  await client.query(`alter default privileges in schema public grant usage, select on sequences to ${appIdent}, ${workerIdent}, ${maintenanceIdent}`)

  const pgbossSchema = await client.query("select 1 from pg_namespace where nspname = 'pgboss_v11'")
  if (pgbossSchema.rowCount === 0) {
    await client.query(`create schema pgboss_v11 authorization ${pgbossIdent}`)
  } else {
    await client.query(`alter schema pgboss_v11 owner to ${pgbossIdent}`)
    await client.query(`
      do $$
      declare
        obj record;
      begin
        for obj in
          select c.relkind, quote_ident(n.nspname) || '.' || quote_ident(c.relname) as target
          from pg_class c
          join pg_namespace n on n.oid = c.relnamespace
          where n.nspname = 'pgboss_v11' and c.relkind in ('r', 'p', 'v', 'm', 'S')
        loop
          if obj.relkind = 'S' then
            execute format('alter sequence %s owner to ${pgbossIdent}', obj.target);
          elsif obj.relkind in ('v', 'm') then
            execute format('alter view %s owner to ${pgbossIdent}', obj.target);
          else
            execute format('alter table %s owner to ${pgbossIdent}', obj.target);
          end if;
        end loop;
        for obj in
          select quote_ident(n.nspname) || '.' || quote_ident(p.proname) || '(' || pg_get_function_identity_arguments(p.oid) || ')' as target
          from pg_proc p
          join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'pgboss_v11'
        loop
          execute format('alter function %s owner to ${pgbossIdent}', obj.target);
        end loop;
        for obj in
          select quote_ident(n.nspname) || '.' || quote_ident(t.typname) as target
          from pg_type t
          join pg_namespace n on n.oid = t.typnamespace
          where n.nspname = 'pgboss_v11' and t.typtype = 'e'
        loop
          execute format('alter type %s owner to ${pgbossIdent}', obj.target);
        end loop;
      end
      $$;
    `)
  }

  await client.query(`grant usage on schema pgboss_v11 to ${maintenanceIdent}`)
  await client.query(`grant select on all tables in schema pgboss_v11 to ${maintenanceIdent}`)
  await client.query(`alter default privileges for role ${pgbossIdent} in schema pgboss_v11 grant select on tables to ${maintenanceIdent}`)

  for (const [setting, value] of /** @type {const} */ ([
    ['statement_timeout', '10s'],
    ['lock_timeout', '2s'],
    ['idle_in_transaction_session_timeout', '15s'],
  ])) {
    await client.query(`alter role ${appIdent} in database ${dbIdent} set ${escapeIdentifier(setting)} to ${escapeLiteral(value)}`)
  }
}
