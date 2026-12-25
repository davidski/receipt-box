import postgres from 'postgres'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Skipped locally without TEST_DATABASE_URL, but a missing URL fails on GitHub Actions so CI cannot silently skip.
const adminUrl = process.env.TEST_DATABASE_URL
if (!adminUrl && process.env.GITHUB_ACTIONS) throw new Error('TEST_DATABASE_URL is required on CI')
if (!adminUrl) console.warn('Skipping the Postgres tests: TEST_DATABASE_URL is not set')

const password = `pa'ss\\w"ord ${process.pid}`
// Roles are cluster-wide: every role here is unique to this run so a shared cluster's own receiptbox_ai is never touched.
const suffix = `${process.pid}_${Date.now()}`
const aiRole = `receiptbox_ai_t${suffix}`
const limitedRole = `receiptbox_noroles_${suffix}`
const creatorRole = `receiptbox_creator_${suffix}`
process.env.AI_DATABASE_ROLE = aiRole

describe.skipIf(!adminUrl)('Ask tools and the AI role on real Postgres', () => {
  const databaseName = `receipt_box_ask_${process.pid}_${Date.now()}`
  let admin: postgres.Sql
  let sql: postgres.Sql
  let ai: postgres.Sql
  let databaseUrl: string
  let migrate: () => Promise<void>
  let ask: typeof import('../server/utils/ask-tools')
  let aiDatabase: typeof import('../server/utils/ai-database')
  let resetDatabase: (sql: any) => Promise<void>

  const tool = (name: string, args: Record<string, unknown> = {}) => ask.runAskTool(sql as any, ai as any, name, args)
  const connectAi = (pass = password) => postgres(...aiDatabase.aiConnection(databaseUrl, undefined, pass))
  const purchase = async (item: string, store: string, date: string, price: number, size: number | null, unit: string | null, sale = false, nonGrocery = false) => {
    await sql`INSERT INTO grocery_stores (name) VALUES (${store}) ON CONFLICT DO NOTHING`
    const [receipt] = await sql<{ id: string }[]>`
      INSERT INTO grocery_receipts (purchased_on, store_id)
      VALUES (${date}, (SELECT id FROM grocery_stores WHERE name = ${store}))
      ON CONFLICT (purchased_on, store_id) DO UPDATE SET updated_at = now() RETURNING id::text
    `
    await sql`
      INSERT INTO grocery_entries (receipt_id, position, item, size, unit, price, sale_item, non_grocery)
      VALUES (${receipt!.id}, (SELECT count(*) + 1 FROM grocery_entries WHERE receipt_id = ${receipt!.id}), ${item}, ${size}, ${unit}, ${price}, ${sale}, ${nonGrocery})
    `
  }
  const dropRole = async () => {
    // Databases go first so the roles hold no privileges when they are dropped.
    for (const name of [aiRole, `${aiRole}_away`, `${aiRole}_c`, `${aiRole}_f`, `${aiRole}_p`, limitedRole, creatorRole]) await admin.unsafe(`DROP ROLE IF EXISTS ${name}`)
  }

  beforeAll(async () => {
    const url = new URL(adminUrl!)
    admin = postgres(adminUrl!, { max: 1 })
    await admin.unsafe(`CREATE DATABASE ${databaseName}`)
    url.pathname = `/${databaseName}`
    databaseUrl = url.href
    process.env.DATABASE_URL = databaseUrl
    process.env.AI_DATABASE_PASSWORD = password
    vi.stubGlobal('useRuntimeConfig', () => ({}))
    const h3 = await import('h3')
    vi.stubGlobal('createError', h3.createError)
    const dbModule = await import('../server/utils/db')
    migrate = dbModule.migrate
    await migrate()
    sql = dbModule.db()
    ask = await import('../server/utils/ask-tools')
    aiDatabase = await import('../server/utils/ai-database')
    ;({ resetDatabase } = await import('../server/utils/database-reset'))
    ai = connectAi()
  })

  afterAll(async () => {
    delete process.env.AI_DATABASE_PASSWORD
    await ai?.end()
    await sql?.end()
    await admin?.unsafe(`DROP DATABASE IF EXISTS ${databaseName} WITH (FORCE)`)
    await dropRole()
    await admin?.end()
  })

  beforeEach(async () => {
    await resetDatabase(sql)
  })

  describe('role setup in migrate()', () => {
    it('creates the role, marks SQL ready, and grants select on exactly the three views', async () => {
      expect(aiDatabase.aiSqlReady()).toBe(true)
      const [role] = await admin`SELECT rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolinherit FROM pg_roles WHERE rolname = ${aiRole}`
      expect(role).toMatchObject({ rolcanlogin: true, rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolinherit: false })
      const grants = await sql<{ table: string, privilege: string }[]>`
        SELECT table_name AS "table", privilege_type AS privilege FROM information_schema.role_table_grants
        WHERE grantee = ${aiRole} AND table_schema = 'public' ORDER BY table_name
      `
      expect(grants).toEqual([
        { table: 'grocery_categories', privilege: 'SELECT' },
        { table: 'grocery_entry_details', privilege: 'SELECT' },
        { table: 'grocery_receipt_details', privilege: 'SELECT' }
      ])
    })

    it('is idempotent and re-grants after the views are recreated', async () => {
      await migrate()
      await migrate()
      expect(await ai`SELECT 1 AS ok`).toEqual([{ ok: 1 }])
      await sql.unsafe(`REVOKE ALL ON grocery_entry_details FROM ${aiRole}`)
      await migrate()
      expect(await ai`SELECT count(*)::int AS n FROM grocery_entry_details`).toEqual([{ n: 0 }])
    })

    it('commits the migration with SQL disabled when the role name is invalid', async () => {
      await sql`DROP VIEW grocery_entry_details`
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      process.env.AI_DATABASE_ROLE = 'invalid-role'
      try {
        await migrate()
        expect(aiDatabase.aiSqlReady()).toBe(false)
        expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('AI_DATABASE_ROLE must be a lowercase identifier'))
        expect(await sql`SELECT count(*)::int AS n FROM grocery_entry_details`).toEqual([{ n: 0 }])
      } finally {
        process.env.AI_DATABASE_ROLE = aiRole
        warn.mockRestore()
        await migrate()
      }
    })

    it('applies a changed password, including quotes and backslashes', async () => {
      const next = `n'ew\\pass''${Date.now()}`
      process.env.AI_DATABASE_PASSWORD = next
      try {
        await migrate()
        const fresh = connectAi(next)
        expect(await fresh`SELECT 1 AS ok`).toEqual([{ ok: 1 }])
        await fresh.end()
        await expect(connectAi(password)`SELECT 1`).rejects.toThrow(/password authentication failed/)
      } finally {
        process.env.AI_DATABASE_PASSWORD = password
        await migrate()
      }
      expect(await ai`SELECT 1 AS ok`).toEqual([{ ok: 1 }])
    })

    it('leaves SQL disabled when no password is configured', async () => {
      delete process.env.AI_DATABASE_PASSWORD
      try {
        await migrate()
        expect(aiDatabase.aiSqlReady()).toBe(false)
      } finally {
        process.env.AI_DATABASE_PASSWORD = password
        await migrate()
      }
      expect(aiDatabase.aiSqlReady()).toBe(true)
    })

    it('without CREATEROLE: uses an existing role silently, otherwise warns once and returns false', async () => {
      await admin.unsafe(`CREATE ROLE ${limitedRole} LOGIN PASSWORD 'x' NOSUPERUSER NOCREATEROLE`)
      const url = new URL(databaseUrl)
      url.username = limitedRole
      url.password = 'x'
      const limited = postgres(url.href, { max: 1 })
      const warn = vi.fn()
      try {
        expect(await limited.begin(tx => aiDatabase.setupAiRole(tx, 'whatever', warn))).toBe(true)
        expect(warn).not.toHaveBeenCalled()
        await admin.unsafe(`ALTER ROLE ${aiRole} RENAME TO ${aiRole}_away`)
        try {
          expect(await limited.begin(tx => aiDatabase.setupAiRole(tx, 'whatever', warn))).toBe(false)
        } finally {
          await admin.unsafe(`ALTER ROLE ${aiRole}_away RENAME TO ${aiRole}`)
        }
      } finally {
        await limited.end()
        await migrate()
      }
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0]![0]).toMatch(/CREATEROLE/)
    })
  })

  describe('as a NOSUPERUSER CREATEROLE app role (the documented production shape)', () => {
    const creatorDb = `${databaseName}_c`
    let creatorUrl: string

    const withCreator = async (role: string, body: (modules: { migrate: () => Promise<void>, db: () => postgres.Sql, ai: typeof aiDatabase }) => Promise<void>) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      process.env.DATABASE_URL = creatorUrl
      process.env.AI_DATABASE_ROLE = role
      vi.resetModules()
      const fresh = await import('../server/utils/db')
      const ai = await import('../server/utils/ai-database')
      try {
        await body({ migrate: fresh.migrate, db: fresh.db as () => postgres.Sql, ai })
        return warn
      } finally {
        await fresh.db().end()
        process.env.DATABASE_URL = databaseUrl
        process.env.AI_DATABASE_ROLE = aiRole
        warn.mockRestore()
      }
    }

    beforeAll(async () => {
      await admin.unsafe(`CREATE ROLE ${creatorRole} LOGIN PASSWORD 'c' NOSUPERUSER CREATEROLE`)
      await admin.unsafe(`CREATE DATABASE ${creatorDb} OWNER ${creatorRole}`)
      const url = new URL(databaseUrl)
      url.pathname = `/${creatorDb}`
      url.username = creatorRole
      url.password = 'c'
      creatorUrl = url.href
    })

    afterAll(async () => {
      await admin.unsafe(`DROP DATABASE IF EXISTS ${creatorDb} WITH (FORCE)`)
    })

    it('keeps the role usable across restarts: create, then password-only ALTER, twice more through setupAiRole', async () => {
      const role = `${aiRole}_c`
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        await withCreator(role, async ({ migrate, db, ai }) => {
          await migrate()
          expect(ai.aiSqlReady()).toBe(true)
          const creator = db()
          // A restart: migrate() must still commit its own work, here proven by it recreating a dropped view.
          await creator`DROP VIEW grocery_receipt_details`
          await migrate()
          expect(ai.aiSqlReady()).toBe(true)
          expect((await creator`SELECT to_regclass('grocery_receipt_details')::text AS view`)[0]!.view).toBe('grocery_receipt_details')
          await creator.begin(async (tx) => {
            expect(await ai.setupAiRole(tx, 'second-password')).toBe(true)
            expect(await ai.setupAiRole(tx, 'third-password')).toBe(true)
          })
          const limited = postgres(...ai.aiConnection(creatorUrl, undefined, 'third-password'))
          try {
            expect(await limited`SELECT count(*)::int AS n FROM grocery_receipt_details`).toEqual([{ n: 0 }])
          } finally {
            await limited.end()
          }
          const [attributes] = await admin`SELECT rolsuper, rolcreatedb, rolcreaterole, rolinherit FROM pg_roles WHERE rolname = ${role}`
          expect(attributes).toEqual({ rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolinherit: false })
        })
        expect(warn).not.toHaveBeenCalled()
      } finally {
        warn.mockRestore()
      }
    })

    it('a role-setup failure logs one warning, disables SQL, and never aborts migrate()', async () => {
      // The role exists but was not created by this app role, so ALTER ROLE is refused.
      const role = `${aiRole}_f`
      await admin.unsafe(`CREATE ROLE ${role} LOGIN PASSWORD 'x' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`)
      const warnings: string[] = []
      await withCreator(role, async ({ migrate, db, ai }) => {
        vi.spyOn(console, 'warn').mockImplementation((message: string) => { warnings.push(message) })
        await migrate()
        await db()`DROP VIEW grocery_receipt_details`
        await migrate()
        expect(ai.aiSqlReady()).toBe(false)
        expect((await db()`SELECT to_regclass('grocery_receipt_details')::text AS view`)[0]!.view).toBe('grocery_receipt_details')
      })
      expect(warnings).toHaveLength(2) // one per migrate(), none thrown
      expect(warnings[0]).toMatch(/Could not set up the .* role; the Ask SQL tool is disabled/)
    })

    it('refuses an existing role that gained privileges', async () => {
      const role = `${aiRole}_p`
      await withCreator(role, async ({ migrate, ai }) => {
        await migrate()
        expect(ai.aiSqlReady()).toBe(true)
      })
      await admin.unsafe(`ALTER ROLE ${role} CREATEDB`)
      const warnings: string[] = []
      await withCreator(role, async ({ migrate, ai }) => {
        vi.spyOn(console, 'warn').mockImplementation((message: string) => { warnings.push(message) })
        await migrate()
        expect(ai.aiSqlReady()).toBe(false)
      })
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toMatch(/unexpected attributes/)
    })
  })

  describe('run_sql', () => {
    beforeEach(async () => {
      await purchase('Eggs', 'Store A', '2026-01-05', 4, 12, 'ea')
    })

    it('reads the permitted views, strips a trailing semicolon, and returns column names as written', async () => {
      const result = await tool('run_sql', { query: 'SELECT item, location AS store_name FROM grocery_entry_details;' })
      expect(result).toEqual({ rows: [{ item: 'Eggs', store_name: 'Store A' }], truncated: false, items: ['Eggs'] })
      expect((await tool('run_sql', { query: "SELECT 1 AS n -- trailing comment" })).rows).toEqual([{ n: 1 }])
    })

    it('blocks writes, even through a writable CTE', async () => {
      // runSql wraps the query in SELECT * FROM (...), so a bare DML statement cannot even parse.
      await expect(tool('run_sql', { query: "DELETE FROM grocery_entry_details" })).rejects.toThrow(/syntax error/)
      await expect(tool('run_sql', { query: "WITH d AS (DELETE FROM grocery_entries RETURNING 1) SELECT * FROM d" })).rejects.toThrow(/data-modifying|read-only|permission denied/)
      await expect(tool('run_sql', { query: "SELECT set_config('transaction_read_only', 'off', true)" })).rejects.toThrow(/read-write mode must be set before any query/)
      expect(await sql`SELECT count(*)::int AS n FROM grocery_entries`).toEqual([{ n: 1 }])
    })

    it('rejects a second statement', async () => {
      // The subquery wrapper turns the ';' into a parse error before the extended protocol is involved.
      await expect(tool('run_sql', { query: 'SELECT 1; SELECT 2' })).rejects.toThrow(/syntax error/)
      await expect(tool('run_sql', { query: 'SELECT 1; DROP TABLE grocery_entries' })).rejects.toThrow(/syntax error/)
      expect((await sql`SELECT to_regclass('grocery_entries') AS t`)[0]!.t).toBe('grocery_entries')
    })

    it('denies tables outside the three views under the limited role', async () => {
      for (const table of ['grocery_entries', 'grocery_receipts', 'grocery_stores', 'grocery_recipes', 'grocery_user_preferences']) {
        await expect(tool('run_sql', { query: `SELECT * FROM ${table}` })).rejects.toThrow(/permission denied/)
      }
      expect((await tool('run_sql', { query: 'SELECT count(*)::int AS n FROM grocery_categories' })).rows).toHaveLength(1)
    })

    it('times out long queries after 5 seconds', async () => {
      const started = Date.now()
      await expect(tool('run_sql', { query: 'SELECT pg_sleep(30)' })).rejects.toThrow(/statement timeout/)
      expect(Date.now() - started).toBeLessThan(15_000)
    }, 20_000)

    it('caps at 200 rows and flags truncation only above that', async () => {
      const over = await tool('run_sql', { query: 'SELECT g FROM generate_series(1, 500) g' })
      expect(over.rows).toHaveLength(200)
      expect(over.truncated).toBe(true)
      const exact = await tool('run_sql', { query: 'SELECT g FROM generate_series(1, 200) g' })
      expect([exact.rows.length, exact.truncated]).toEqual([200, false])
    })
  })

  describe('search_items, price_history, spending_changes', () => {
    it('finds items by name and returns price history in date order', async () => {
      await purchase('Free Range Eggs', 'Store A', '2026-01-05', 4, 12, 'ea')
      await purchase('Free Range Eggs', 'Store A', '2026-02-05', 6, 12, 'ea', true)
      await purchase('Milk', 'Store A', '2026-02-05', 3, 1, 'L')
      expect((await tool('search_items', { query: 'eggs' })).rows).toMatchObject([{ value: 'Free Range Eggs', location: 'Store A', price: 6 }])
      expect((await tool('search_items', { query: 'eggs' })).items).toEqual(['Free Range Eggs'])
      expect((await tool('price_history', { item: 'free range eggs', start: '2026-01-01', end: '2026-01-31' })).rows).toEqual([{ purchase: 1, unitPrice: 0.3333, sale: false }])
      expect((await tool('price_history', { item: 'Free Range Eggs', start: null, end: null })).rows).toHaveLength(2)
    })

    it('summarizes spending for a period', async () => {
      await purchase('Eggs', 'Store A', '2026-01-05', 10, 12, 'ea')
      await purchase('Eggs', 'Store A', '2026-02-05', 30, 12, 'ea')
      const [payload] = (await tool('spending_changes', { period: 'all' })).rows as any[]
      expect(payload.monthlyTotals).toEqual([{ month: '2026-01', total: 10 }, { month: '2026-02', total: 30 }])
      expect(payload.itemChanges).toHaveLength(1)
    })

    it('compares item spending for two named months', async () => {
      await purchase('Eggs', 'Store A', '2026-03-05', 12.5, 12, 'ea')
      await purchase('Eggs', 'Store A', '2026-04-05', 4.25, 12, 'ea')
      await purchase('eggs', 'Store A', '2026-03-10', 2, 12, 'ea')
      await purchase('Eggs', 'Store A', '2026-03-12', 100, 12, 'ea', false, true)
      await purchase('Milk', 'Store A', '2026-03-05', 3, 1, 'L')
      await purchase('Bread', 'Store A', '2026-04-05', 5, 1, 'ea')
      await purchase('Boundary item', 'Store A', '2026-02-28', 100, 1, 'ea')
      await purchase('Boundary item', 'Store A', '2026-03-01', 2, 1, 'ea')
      await purchase('Boundary item', 'Store A', '2026-04-30', 5, 1, 'ea')
      await purchase('Boundary item', 'Store A', '2026-05-01', 200, 1, 'ea')
      await purchase('Same total', 'Store A', '2026-03-05', 7, 1, 'ea')
      await purchase('Same total', 'Store A', '2026-04-05', 7, 1, 'ea')
      const result = await tool('spending_comparison', { from_month: '2026-03', to_month: '2026-04' })
      expect(result.rows.map(row => ({ ...row, item: row.item.toLowerCase() }))).toMatchObject([
        { item: 'eggs', before: 14.5, after: 4.25, purchasesBefore: 2, purchasesAfter: 1, change: -10.25 },
        { item: 'bread', before: 0, after: 5, change: 5 },
        { item: 'boundary item', before: 2, after: 5, purchasesBefore: 1, purchasesAfter: 1, change: 3 },
        { item: 'milk', before: 3, after: 0, change: -3 }
      ])
      expect(result.truncated).toBe(false)
    })
  })

  describe('price_anomalies', () => {
    const anomalies = async (args: Record<string, unknown> = {}) =>
      (await tool('price_anomalies', { start: '2026-04-01', end: '2026-04-30', threshold_pct: null, ...args })).rows as any[]
    const history = async (item: string, price = 4, unit = 'ea', size = 1) => {
      for (const date of ['2026-01-05', '2026-02-05', '2026-03-05']) await purchase(item, 'Store A', date, price, size, unit)
    }

    it('flags a purchase above the trailing median and reports the comparison', async () => {
      await history('Eggs', 4, 'ea', 12)
      await purchase('Eggs', 'Store B', '2026-04-05', 6, 12, 'ea')
      expect((await tool('price_anomalies', { start: '2026-04-01', end: '2026-04-30', threshold_pct: null })).items).toEqual(['Eggs'])
      expect(await anomalies()).toEqual([{ item: 'Eggs', store: 'Store B', date: '2026-04-05', paid: 6, paidUnitPrice: 0.5, medianUnitPrice: 0.3333, pctOver: 50 }])
    })

    it('treats the threshold as strictly greater-than', async () => {
      await history('Milk', 2, 'L')
      await purchase('Milk', 'Store A', '2026-04-05', 2.5, 1, 'L')
      expect(await anomalies()).toEqual([])
      expect(await anomalies({ threshold_pct: 24 })).toHaveLength(1)
      expect(await anomalies({ threshold_pct: 25 })).toEqual([])
    })

    it('excludes sale purchases from the median', async () => {
      await history('Bread', 4)
      for (const date of ['2026-03-10', '2026-03-12', '2026-03-14']) await purchase('Bread', 'Store A', date, 1, 1, 'ea', true)
      await purchase('Bread', 'Store A', '2026-04-05', 4.4, 1, 'ea')
      expect(await anomalies()).toEqual([])
    })

    it('needs at least three prior observations in the same unit', async () => {
      await purchase('Cheese', 'Store A', '2026-02-05', 5, 1, 'lb')
      await purchase('Cheese', 'Store A', '2026-03-05', 5, 1, 'lb')
      await purchase('Cheese', 'Store A', '2026-04-05', 10, 1, 'lb')
      expect(await anomalies()).toEqual([])
      await purchase('Butter', 'Store A', '2026-01-05', 4, 1, 'lb')
      await purchase('Butter', 'Store A', '2026-02-05', 4, 1, 'lb')
      await purchase('Butter', 'Store A', '2026-03-05', 4, 454, 'g')
      await purchase('Butter', 'Store A', '2026-04-05', 9, 1, 'lb')
      expect(await anomalies()).toEqual([])
    })

    it('ignores history older than 365 days and returns nothing for an empty range', async () => {
      for (const date of ['2024-01-05', '2024-02-05', '2024-03-05']) await purchase('Rice', 'Store A', date, 2, 1, 'kg')
      await purchase('Rice', 'Store A', '2026-04-05', 9, 1, 'kg')
      expect(await anomalies()).toEqual([])
      expect(await anomalies({ start: '2030-01-01', end: '2030-12-31' })).toEqual([])
    })
  })

  describe('store_price_gaps', () => {
    const gaps = async (args: Record<string, unknown> = {}) =>
      (await tool('store_price_gaps', { start: null, end: null, min_purchases: null, ...args })).rows as any[]

    it('ranks savings against the cheapest store median, scaling per-100 g and mL prices by size', async () => {
      await purchase('Rice', 'Store A', '2026-01-05', 3, 1000, 'g')
      await purchase('Rice', 'Store A', '2026-02-05', 3, 1000, 'g')
      await purchase('Rice', 'Store B', '2026-03-05', 2.5, 500, 'g')
      await purchase('Oil', 'Store A', '2026-01-05', 5, 1, 'L')
      await purchase('Oil', 'Store B', '2026-02-05', 7, 1, 'L')
      expect(await gaps()).toEqual([
        { item: 'Oil', unit: 'L', cheapestStore: 'Store A', cheapestMedianUnitPrice: 5, purchasesElsewhere: 1, potentialSavings: 2 },
        { item: 'Rice', unit: 'G', cheapestStore: 'Store A', cheapestMedianUnitPrice: 0.3, purchasesElsewhere: 1, potentialSavings: 1 }
      ])
      expect(await gaps({ min_purchases: 4 })).toEqual([])
    })

    it('needs two stores, ignores single-store items, and respects the date range', async () => {
      await purchase('Eggs', 'Store A', '2026-01-05', 4, 12, 'ea')
      await purchase('Eggs', 'Store A', '2026-02-05', 5, 12, 'ea')
      expect(await gaps()).toEqual([])
      await purchase('Eggs', 'Store B', '2026-03-05', 6, 12, 'ea')
      expect(await gaps()).toHaveLength(1)
      expect(await gaps({ start: '2026-03-01', end: '2026-03-31' })).toEqual([])
      expect(await gaps({ start: '2030-01-01', end: '2030-01-31' })).toEqual([])
    })

    it('does not count a purchase cheaper than the cheapest median as savings', async () => {
      await purchase('Tea', 'Store A', '2026-01-05', 4, 1, 'ea')
      await purchase('Tea', 'Store A', '2026-01-06', 4, 1, 'ea')
      await purchase('Tea', 'Store B', '2026-02-05', 3, 1, 'ea')
      await purchase('Tea', 'Store B', '2026-02-06', 3, 1, 'ea')
      const [row] = await gaps()
      expect(row).toMatchObject({ cheapestStore: 'Store B', purchasesElsewhere: 2, potentialSavings: 2 })
    })
  })
})
