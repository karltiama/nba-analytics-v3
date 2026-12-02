/**
 * Durable keyset progress for acquisition retention.
 * One lease, one cursor. A second runner does not scan or delete.
 * An interrupted run releases the lease and leaves the cursor where the
 * last completed row committed it. Reaching the retention window wraps
 * to the oldest row so a blocked record is reconsidered.
 * The cursor is two strings. It does not copy provider bodies.
 */

export const ACQUISITION_CANARY_MAX_BATCHES = 1;
export const ACQUISITION_SCHEDULED_MAX_BATCHES = 4;
export const ACQUISITION_SCHEDULED_MAX_DELETES = 100;
/** Under the 30s Lambda timeout. A slow archive read stops inside this clock. */
export const ACQUISITION_RETENTION_DEADLINE_MS = 20_000;
/**
 * Canary latency was about 100ms per S3 read. Two hundred reads fill the
 * 20s deadline. This cap stops a loop; it does not raise the deadline.
 */
export const ACQUISITION_S3_MAX_READS = 200;
/** One create-only cold object per deletion, and no more than one invocation allows. */
export const ACQUISITION_S3_MAX_PUTS = ACQUISITION_SCHEDULED_MAX_DELETES;
export const ACQUISITION_CURSOR_LEASE_MS = 25_000;

export type RetentionCursor = {
  startedAt: string;
  requestId: string;
};

export type RetentionCursorLease = {
  token: string;
  cursor: RetentionCursor | null;
};

export interface RetentionCursorStore {
  claim(now: Date, owner: string): Promise<RetentionCursorLease | null>;
  commit(token: string, cursor: RetentionCursor | null, now?: Date): Promise<void>;
  release(token: string): Promise<void>;
}

export class MemoryRetentionCursorStore implements RetentionCursorStore {
  private cursor: RetentionCursor | null = null;
  private token: string | null = null;
  private until = 0;
  private clock = 0;
  private sequence = 0;

  async claim(now: Date, owner: string): Promise<RetentionCursorLease | null> {
    if (this.token && this.until > now.getTime()) return null;
    this.sequence += 1;
    this.token = `${owner}:${this.sequence}`;
    this.clock = now.getTime();
    this.until = this.clock + ACQUISITION_CURSOR_LEASE_MS;
    return { token: this.token, cursor: this.cursor ? { ...this.cursor } : null };
  }

  async commit(token: string, cursor: RetentionCursor | null, now: Date = new Date(this.clock)): Promise<void> {
    if (token !== this.token || this.until <= now.getTime()) throw new Error('retention cursor lease does not match');
    this.cursor = cursor ? { ...cursor } : null;
  }

  async release(token: string): Promise<void> {
    if (token !== this.token) return;
    this.token = null;
    this.until = 0;
  }
}

type CursorSql = {
  query(sql: string, params?: readonly unknown[]): Promise<{ rows: readonly Record<string, unknown>[] }>;
};

export function pgRetentionCursorStore(client: CursorSql): RetentionCursorStore {
  return {
    async claim(now, owner) {
      void now;
      const result = await client.query(
        'SELECT claimed, lease_token, cursor_started_at, cursor_request_id FROM raw.claim_acquisition_retention_progress($1::text, $2::integer)',
        [owner, ACQUISITION_CURSOR_LEASE_MS]
      );
      const row = result.rows[0];
      if (!row || row.claimed !== true || typeof row.lease_token !== 'string') return null;
      const startedAt = row.cursor_started_at;
      const requestId = row.cursor_request_id;
      const cursor = typeof startedAt === 'string' && typeof requestId === 'string'
        ? { startedAt, requestId }
        : null;
      return { token: row.lease_token, cursor };
    },
    async commit(token, cursor) {
      await client.query(
        'SELECT raw.commit_acquisition_retention_progress($1::text, $2::text, $3::text)',
        [token, cursor?.startedAt ?? null, cursor?.requestId ?? null]
      );
    },
    async release(token) {
      await client.query('SELECT raw.release_acquisition_retention_progress($1::text)', [token]);
    },
  };
}

export class RetentionRunStop extends Error {
  readonly stopReason: 'execution_deadline' | 's3_budget';

  constructor(stopReason: 'execution_deadline' | 's3_budget') {
    super(stopReason);
    this.name = 'RetentionRunStop';
    this.stopReason = stopReason;
  }
}

export function assertWithinExecutionDeadline(deadlineAt: number): void {
  if (Date.now() >= deadlineAt) throw new RetentionRunStop('execution_deadline');
}

export async function withExecutionDeadline<T>(work: Promise<T>, deadlineAt: number): Promise<T> {
  assertWithinExecutionDeadline(deadlineAt);
  const remaining = deadlineAt - Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new RetentionRunStop('execution_deadline')), remaining);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
