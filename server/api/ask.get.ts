import { aiConfig } from '../utils/ai'
import { aiSqlReady } from '../utils/ai-database'

// Contract: { enabled, sql }; sql is true only when the read-only run_sql tool is set up.
export default defineEventHandler(() => ({ enabled: aiConfig() !== null, sql: aiConfig() !== null && aiSqlReady() }))
