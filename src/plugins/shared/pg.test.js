import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Client } from 'pg'
import { loadConfig } from '#config/config.js'

test('fresh database sessions bound SQL execution and lock waits', async t => {
  const client = new Client({ connectionString: loadConfig('api').DATABASE_URL, ssl: false })
  await client.connect()
  t.after(() => client.end())

  const { rows } = await client.query(`
    select current_setting('statement_timeout') as statement,
      current_setting('lock_timeout') as lock,
      current_setting('idle_in_transaction_session_timeout') as idle
  `)
  assert.deepEqual(rows, [{ statement: '1min', lock: '5s', idle: '30s' }])

  // Use a shorter value to verify cancellation without a minute-long sleep.
  await client.query("set statement_timeout = '30ms'")
  await assert.rejects(client.query('select pg_sleep(1)'), { code: '57014' })
  await client.query('select 1')
})
