import postgres from 'postgres'

// Fixed in production; AI_DATABASE_ROLE exists so tests can use a unique role on a shared cluster. Spliced into SQL, so strictly validated.
export function aiRoleName() {
  const name = process.env.AI_DATABASE_ROLE?.trim() || 'receiptbox_ai'
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(name)) throw new Error('AI_DATABASE_ROLE must be a lowercase identifier')
  return name
}
const aiViews = ['grocery_entry_details', 'grocery_receipt_details', 'grocery_categories']

type Tx = postgres.TransactionSql
let ready = false

// True only after migrate() created the read-only role; gates the run_sql tool.
export const aiSqlReady = () => ready
export const setAiSqlReady = (value: boolean) => { ready = value }

// Creates or updates the least-privilege role the run_sql tool connects as. Call after the views exist, inside the migration transaction.
// Never throws: any failure is rolled back to a savepoint, logged once, and leaves the SQL tool off so migrate() still commits.
export async function setupAiRole(tx: Tx, password: string, warn: (message: string) => void = console.warn): Promise<boolean> {
  let role: string | undefined
  try {
    const name = aiRoleName()
    role = name
    return await tx.savepoint(sp => configureRole(sp, name, password, warn))
  } catch (cause) {
    warn(`Could not set up the ${role ?? 'AI database'} role; the Ask SQL tool is disabled: ${cause instanceof Error ? cause.message : String(cause)}`)
    return false
  }
}

async function configureRole(tx: Tx, role: string, password: string, warn: (message: string) => void): Promise<boolean> {
  const [me] = await tx<{ allowed: boolean }[]>`
    SELECT rolsuper OR rolcreaterole AS allowed FROM pg_roles WHERE rolname = current_user
  `
  const [existing] = await tx<{ drifted: boolean }[]>`
    SELECT (rolsuper OR rolcreatedb OR rolcreaterole OR rolinherit OR rolreplication OR rolbypassrls OR NOT rolcanlogin) AS drifted
    FROM pg_roles WHERE rolname = ${role}
  `
  // An existing role must still be least-privilege; attributes are fixed at CREATE time and never altered here.
  if (existing?.drifted) {
    warn(`The ${role} role has unexpected attributes (superuser, createdb, createrole, inherit, replication, bypassrls, or no login); the Ask SQL tool is disabled. Recreate it as described in the README.`)
    return false
  }
  if (!me?.allowed) {
    // A role an administrator created by hand (see the README) is used as-is; otherwise there is nothing to connect as.
    if (existing) return true
    warn(`AI_DATABASE_PASSWORD is set but the database user lacks CREATEROLE and ${role} does not exist; the Ask SQL tool is disabled. See the README for the manual setup.`)
    return false
  }
  // CREATE/ALTER ROLE cannot take bind parameters, so the server quotes the literal (%L) and the result is run as-is.
  // ALTER sends only the password: a non-superuser may not restate SUPERUSER or CREATEDB, even unchanged.
  const template = existing
    ? `ALTER ROLE ${role} PASSWORD %L`
    : `CREATE ROLE ${role} LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`
  const [formatted] = await tx<{ statement: string }[]>`SELECT format(${template}::text, ${password}::text) AS statement`
  await tx.unsafe(formatted!.statement)
  await tx.unsafe(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${role}`)
  await tx.unsafe(`GRANT USAGE ON SCHEMA public TO ${role}`)
  await tx.unsafe(`GRANT SELECT ON ${aiViews.join(', ')} TO ${role}`)
  return true
}

// Same host/port/database (or Unix socket) as the main client; only the user and password differ.
export function aiConnection(databaseUrl: string, socketPath: string | undefined, password: string): [string, postgres.Options<{}>] {
  return [databaseUrl, {
    path: socketPath || undefined,
    username: aiRoleName(),
    password,
    max: 2,
    idle_timeout: 20,
    connect_timeout: 10
  }]
}
