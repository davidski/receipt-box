import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'node:test'
import { aiConnection, aiRoleName, aiSqlReady, setAiSqlReady, setupAiRole } from '../server/utils/ai-database.ts'

afterEach(() => { delete process.env.AI_DATABASE_ROLE })

describe('aiRoleName', () => {
  test('defaults to receiptbox_ai, honours a valid override, and rejects anything spliceable', () => {
    assert.equal(aiRoleName(), 'receiptbox_ai')
    process.env.AI_DATABASE_ROLE = ' test_role_1 '
    assert.equal(aiRoleName(), 'test_role_1')
    for (const bad of ['Bad', 'a-b', 'x; DROP ROLE y', '1abc', 'a'.repeat(64)]) {
      process.env.AI_DATABASE_ROLE = bad
      assert.throws(() => aiRoleName(), /lowercase identifier/, bad)
    }
  })
})

describe('aiConnection', () => {
  test('keeps the main target and overrides only the user and password', () => {
    const [url, options] = aiConnection('postgres://receiptbox:main-secret@db.example:5432/receiptbox', undefined, 'ai-pass')
    assert.equal(url, 'postgres://receiptbox:main-secret@db.example:5432/receiptbox')
    assert.deepEqual([options.username, options.password, options.max, options.path], ['receiptbox_ai', 'ai-pass', 2, undefined])
    assert.equal('transform' in options, false)
  })
  test('carries the Unix socket path', () => {
    const [, options] = aiConnection('postgres://receiptbox@localhost/receiptbox', '/var/run/postgresql/.s.PGSQL.5432', 'p')
    assert.equal(options.path, '/var/run/postgresql/.s.PGSQL.5432')
    assert.equal(aiConnection('postgres://h/db', '', 'p')[1].path, undefined)
  })
})

// A fake transaction answering the three setup queries in order: current user, existing role, formatted statement.
const fakeTx = ({ allowed, role }) => {
  const statements = []
  const answers = [[{ allowed }], role ? [role] : [], [{ statement: 'FORMATTED' }]]
  const tx = async () => answers.shift() ?? []
  tx.unsafe = async (statement) => { statements.push(statement) }
  tx.savepoint = callback => callback(tx)
  return { tx, statements }
}

describe('setupAiRole', () => {
  test('warns once and returns false for an invalid role name', async () => {
    process.env.AI_DATABASE_ROLE = 'invalid-role'
    const { tx, statements } = fakeTx({ allowed: true })
    const warnings = []
    assert.equal(await setupAiRole(tx, 'secret', message => warnings.push(message)), false)
    assert.deepEqual(statements, [])
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /Ask SQL tool is disabled: AI_DATABASE_ROLE must be a lowercase identifier/)
  })

  test('creates a missing role, then grants only the three views', async () => {
    const { tx, statements } = fakeTx({ allowed: true })
    assert.equal(await setupAiRole(tx, 'secret', () => assert.fail('no warning expected')), true)
    assert.deepEqual(statements, [
      'FORMATTED',
      'REVOKE ALL ON ALL TABLES IN SCHEMA public FROM receiptbox_ai',
      'GRANT USAGE ON SCHEMA public TO receiptbox_ai',
      'GRANT SELECT ON grocery_entry_details, grocery_receipt_details, grocery_categories TO receiptbox_ai'
    ])
  })

  test('alters an existing role by password only', async () => {
    const templates = []
    const { tx } = fakeTx({ allowed: true, role: { drifted: false } })
    const spy = async (strings, ...values) => { if (strings.join('?').includes('format(')) templates.push(values[0]); return tx(strings, ...values) }
    spy.unsafe = tx.unsafe
    spy.savepoint = callback => callback(spy)
    assert.equal(await setupAiRole(spy, 'secret', () => assert.fail('no warning expected')), true)
    assert.deepEqual(templates, ['ALTER ROLE receiptbox_ai PASSWORD %L'])
  })

  test('uses a role an administrator already created when the user cannot create roles', async () => {
    const { tx, statements } = fakeTx({ allowed: false, role: { drifted: false } })
    const warnings = []
    assert.equal(await setupAiRole(tx, 'secret', message => warnings.push(message)), true)
    assert.deepEqual([statements.length, warnings.length], [0, 0])
  })

  test('warns once and reports false when it cannot create roles and none exists', async () => {
    const { tx, statements } = fakeTx({ allowed: false })
    const warnings = []
    assert.equal(await setupAiRole(tx, 'secret', message => warnings.push(message)), false)
    assert.equal(statements.length, 0)
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /CREATEROLE/)
    assert.ok(!warnings[0].includes('secret'))
  })

  test('refuses an existing role with extra attributes', async () => {
    for (const allowed of [true, false]) {
      const { tx, statements } = fakeTx({ allowed, role: { drifted: true } })
      const warnings = []
      assert.equal(await setupAiRole(tx, 'secret', message => warnings.push(message)), false)
      assert.equal(statements.length, 0)
      assert.match(warnings[0], /unexpected attributes/)
    }
  })

  test('turns any failure into one warning and false instead of throwing', async () => {
    const tx = async () => { throw new Error('permission denied to alter role') }
    tx.savepoint = callback => callback(tx)
    const warnings = []
    assert.equal(await setupAiRole(tx, 'secret', message => warnings.push(message)), false)
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /receiptbox_ai.*disabled.*permission denied to alter role/)
    const odd = async () => { throw 'weird' }
    odd.savepoint = callback => callback(odd)
    assert.equal(await setupAiRole(odd, 'secret', (message) => { warnings.push(message) }), false)
    assert.match(warnings[1], /weird/)
  })
})

test('readiness flag toggles', () => {
  setAiSqlReady(true)
  assert.equal(aiSqlReady(), true)
  setAiSqlReady(false)
  assert.equal(aiSqlReady(), false)
})
