import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { aiConnection, aiRoleName, aiSqlReady, setAiSqlReady, setupAiRole } from '../server/utils/ai-database.ts'

describe('aiConnection', () => {
  test('keeps the main target and overrides only the user and password', () => {
    const [url, options] = aiConnection('postgres://receiptbox:main-secret@db.example:5432/receiptbox', undefined, 'ai-pass')
    assert.equal(url, 'postgres://receiptbox:main-secret@db.example:5432/receiptbox')
    assert.deepEqual([options.username, options.password, options.max, options.path], [aiRoleName, 'ai-pass', 2, undefined])
    assert.equal('transform' in options, false)
  })
  test('carries the Unix socket path', () => {
    const [, options] = aiConnection('postgres://receiptbox@localhost/receiptbox', '/var/run/postgresql/.s.PGSQL.5432', 'p')
    assert.equal(options.path, '/var/run/postgresql/.s.PGSQL.5432')
    assert.equal(aiConnection('postgres://h/db', '', 'p')[1].path, undefined)
  })
})

describe('setupAiRole without CREATEROLE', () => {
  const answers = (allowed, existing) => {
    const queries = []
    const tx = async (strings) => { queries.push(strings.join('?')); return queries.length === 1 ? [{ allowed }] : existing ? [{ '?column?': 1 }] : [] }
    return { tx, queries }
  }
  test('uses a role an administrator already created, without a warning', async () => {
    const { tx, queries } = answers(false, true)
    tx.unsafe = async () => { throw new Error('must not run') }
    const warnings = []
    assert.equal(await setupAiRole(tx, 'secret', message => warnings.push(message)), true)
    assert.deepEqual([queries.length, warnings.length], [2, 0])
  })
  test('warns once, runs nothing else, and reports false', async () => {
    const { tx, queries } = answers(false, false)
    tx.unsafe = async () => { throw new Error('must not run') }
    const warnings = []
    assert.equal(await setupAiRole(tx, 'secret', message => warnings.push(message)), false)
    assert.equal(queries.length, 2)
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /CREATEROLE/)
    assert.ok(!warnings[0].includes('secret'))
  })
  test('readiness flag toggles', () => {
    setAiSqlReady(true)
    assert.equal(aiSqlReady(), true)
    setAiSqlReady(false)
    assert.equal(aiSqlReady(), false)
  })
})
