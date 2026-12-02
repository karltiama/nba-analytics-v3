import { Pool } from 'pg';
import { databaseCredentialMode } from '@/lib/db/credential-mode';
import { databaseSession } from '@/lib/db/session-context';

const SETTLEMENT_ROLE = 'court_context_paper_settle';
let settlementPool: Pool | undefined;

function settlementConnection(): Pool {
  if (databaseCredentialMode() !== 'restricted') {
    throw new Error('settlement identity is unavailable outside restricted mode');
  }
  const connectionString = process.env.SUPABASE_DB_URL_SETTLEMENT?.trim();
  if (!connectionString) throw new Error('Missing SUPABASE_DB_URL_SETTLEMENT');
  if (!settlementPool) {
    const supabase =
      connectionString.includes('supabase.co') || connectionString.includes('pooler.supabase.com');
    settlementPool = new Pool({
      connectionString,
      ssl: supabase ? { rejectUnauthorized: false } : undefined,
      max: 1,
      connectionTimeoutMillis: Number(process.env.DB_CONNECTION_TIMEOUT_MS ?? 10000),
      statement_timeout: Number(process.env.DB_STATEMENT_TIMEOUT_MS ?? 30000),
    });
    settlementPool.on('error', () => undefined);
  }
  return settlementPool;
}

/**
 * Scheduled paper settlement uses its own role. The website role cannot
 * become this role, and a session setting cannot turn the privilege on.
 */
export async function withSettlementDatabase<T>(fn: () => Promise<T>): Promise<T> {
  const client = await settlementConnection().connect();
  let destroy = false;
  try {
    await client.query('begin');
    const identity = await client.query<{ role: string }>('select current_user as role');
    if (identity.rows[0]?.role !== SETTLEMENT_ROLE) {
      throw new Error('settlement identity rejected');
    }
    const result = await databaseSession.run(client, fn);
    await client.query('commit');
    return result;
  } catch (error) {
    try {
      await client.query('rollback');
    } catch {
      destroy = true;
    }
    throw error;
  } finally {
    client.release(destroy);
  }
}
