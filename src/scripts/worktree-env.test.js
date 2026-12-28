import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { parseEnv } from 'node:util'

import { worktreeEnv } from './worktree-env.js'

test('replaces duplicate managed settings and adds missing settings without changing unrelated values', () => {
  const source = '# Existing configuration\nexport DATABASE_URL="postgres://localhost/old"\nPGDATABASE=old\nPGDATABASE=older\nOTHER="first line\nDATABASE_URL=not an assignment\nlast line"\n'
  const overrides = { DATABASE_URL: 'postgres://localhost/clone', PGDATABASE: 'clone', PGHOST: 'localhost' }
  const result = worktreeEnv(source, overrides)

  assert.deepEqual({ ...parseEnv(result) }, { OTHER: 'first line\nDATABASE_URL=not an assignment\nlast line', ...overrides })
  assert.equal((result.match(/^PGDATABASE=/gm) ?? []).length, 1)
  assert.equal((result.match(/^DATABASE_URL=/gm) ?? []).length, 2) // One occurrence is inside OTHER's value.
  assert.match(result, /# Existing configuration/)
})

test('rejects values that cannot be quoted safely', () => {
  assert.throws(() => worktreeEnv('', { PGUSER: '"\'`' }), /Cannot quote PGUSER/)
})
