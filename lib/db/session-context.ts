import { AsyncLocalStorage } from 'node:async_hooks';
import type { PoolClient } from 'pg';

const USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const databaseSession = new AsyncLocalStorage<PoolClient>();

export type VerifiedDatabaseIdentity = {
  userId: string;
};

export function verifiedUserId(identity: VerifiedDatabaseIdentity): string {
  const userId = identity.userId?.trim() ?? '';
  if (!USER_ID.test(userId)) {
    throw new Error('missing verified database user');
  }
  return userId;
}

async function inTransaction<T>(
  setup: (client: PoolClient) => Promise<void>,
  fn: () => Promise<T>
): Promise<T> {
  const { default: pool } = await import('@/lib/db');
  const client = await pool.connect();
  let destroy = false;
  try {
    await client.query('begin');
    await setup(client);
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
    try {
      const left = await client.query<{ claims: string | null; sub: string | null }>(
        `select current_setting('request.jwt.claims', true) as claims,
                current_setting('request.jwt.claim.sub', true) as sub`
      );
      const row = left.rows[0];
      if (row?.claims || row?.sub) {
        await client.query(
          `select set_config('request.jwt.claims', '', false),
                  set_config('request.jwt.claim.sub', '', false)`
        );
        destroy = true;
      }
    } catch {
      destroy = true;
    }
    client.release(destroy);
  }
}

/** Bind auth.uid() to the verified session user for this transaction only. */
export function withVerifiedDatabaseUser<T>(
  identity: VerifiedDatabaseIdentity,
  fn: () => Promise<T>
): Promise<T> {
  const userId = verifiedUserId(identity);
  const claims = JSON.stringify({ sub: userId, role: 'authenticated' });
  return inTransaction(async (client) => {
    await client.query(
      `select set_config('request.jwt.claims', $1, true),
              set_config('request.jwt.claim.sub', $2, true)`,
      [claims, userId]
    );
  }, fn);
}

