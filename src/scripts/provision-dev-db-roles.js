import { Client } from 'pg'
import { loadEnvironment } from '#config/config.js'
import { DEV_DB_ROLES, ownerDatabaseUrlFromEnv, provisionDevDatabaseRoles } from '#lib/dev-db-roles.js'

const env = loadEnvironment()
const ownerUrl = ownerDatabaseUrlFromEnv(env)
const databaseName = decodeURIComponent(ownerUrl.pathname.slice(1))

const client = new Client({
  connectionString: ownerUrl.toString(),
  ssl: false,
  connectionTimeoutMillis: 5000,
})

await client.connect()
try {
  await provisionDevDatabaseRoles(client, { databaseName })
  console.log(`Provisioned dev database roles (${Object.values(DEV_DB_ROLES).join(', ')}) on ${databaseName}`)
} finally {
  await client.end()
}
