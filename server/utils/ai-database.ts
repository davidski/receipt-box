import postgres from 'postgres'

export const aiRoleName = 'receiptbox_ai'
const aiViews = ['grocery_entry_details', 'grocery_receipt_details', 'grocery_categories']

type Tx = postgres.TransactionSql
let ready = false

// True only after migrate() created the read-only role; gates the run_sql tool.
export const aiSqlReady = () => ready
export const setAiSqlReady = (value: boolean) => { ready = value }

// Creates or updates the least-privilege role the run_sql tool connects as. Call after the views exist.
// Returns false (with one warning) when the app role may not manage roles, so the SQL tool stays off.
export async function setupAiRole(tx: Tx, password: string, warn: (message: string) => void = console.warn): Promise<boolean> {
  const [me] = await tx<{ allowed: boolean }[]>`
    SELECT rolsuper OR rolcreaterole AS allowed FROM pg_roles WHERE rolname = current_user
  `
  const [existing] = await tx`SELECT 1 FROM pg_roles WHERE rolname = ${aiRoleName}`
  if (!me?.allowed) {
    // A role an administrator created by hand (see the README) is used as-is; otherwise there is nothing to connect as.
    if (existing) return true
    warn('AI_DATABASE_PASSWORD is set but the database user lacks CREATEROLE and receiptbox_ai does not exist; the Ask SQL tool is disabled. See the README for the manual setup.')
    return false
  }
  const verb = existing ? 'ALTER' : 'CREATE'
  // CREATE/ALTER ROLE cannot take bind parameters, so the server quotes the literal (%L) and the result is run as-is.
  const [formatted] = await tx<{ statement: string }[]>`
    SELECT format(${`${verb} ROLE ${aiRoleName} LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`}::text, ${password}::text) AS statement
  `
  await tx.unsafe(formatted!.statement)
  await tx.unsafe(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${aiRoleName}`)
  await tx.unsafe(`GRANT USAGE ON SCHEMA public TO ${aiRoleName}`)
  await tx.unsafe(`GRANT SELECT ON ${aiViews.join(', ')} TO ${aiRoleName}`)
  return true
}

// Same host/port/database (or Unix socket) as the main client; only the user and password differ.
export function aiConnection(databaseUrl: string, socketPath: string | undefined, password: string): [string, postgres.Options<{}>] {
  return [databaseUrl, {
    path: socketPath || undefined,
    username: aiRoleName,
    password,
    max: 2,
    idle_timeout: 20,
    connect_timeout: 10
  }]
}
