/**
 * Scoreboard reservation fence.
 * An active hold is released only after this process holds the writer lock,
 * the owner's session is absent, and a fresh measurement is newer than that proof.
 * Timeout and inWrite false are not enough.
 */

import {
  assessStrandedRecovery,
  type AdmissionMeasurement,
  type StorageReservationStore,
} from '@/lib/ops/storage-admission';

/** Session advisory lock for scoreboard-collector. Game-status uses a different key. */
export const SCOREBOARD_WRITER_FENCE_KEY = '590210324001';
/** Matches the scoreboard Lambda timeout. Younger holds stay reserved. */
export const SCOREBOARD_OWNER_MIN_IDLE_MS = 55_000;
export const SCOREBOARD_WRITER_ID = 'scoreboard-collector';

export function reservationApplicationName(writerId: string, invocationId: string): string {
  const name = `${writerId}:${invocationId}`;
  if (name.length > 63) throw new Error('reservation application_name exceeds 63 bytes');
  return name;
}

export type FenceClient = {
  query: (sql: string, values?: readonly unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;
  release?: () => void;
};

export type FencePool = {
  connect: () => Promise<FenceClient>;
};

export type IdleOwnerProofInput = {
  now: string;
  invocationId: string;
  writerId: string;
  boundBytes: number;
  expectedVersion: number;
  intentAt: string | undefined;
  inWrite: boolean | undefined;
  processTimedOut?: boolean;
  writerLockHeld: boolean;
  ownerSessionAbsent: boolean;
  activityObservedAt: string;
  measurement: AdmissionMeasurement;
  minimumIdleMs?: number;
};

/** Pure gate. Callers still have to pass the conditional ledger release. */
export function assessIdleOwnerRecovery(input: IdleOwnerProofInput): { ok: true } | { ok: false; reason: string } {
  if (input.writerLockHeld !== true || input.ownerSessionAbsent !== true) {
    if (input.processTimedOut === true) {
      return { ok: false, reason: 'a process timeout is not proof that database writes have stopped' };
    }
    if (input.inWrite === false) {
      return { ok: false, reason: 'inWrite false is not proof that the owner has stopped' };
    }
    return { ok: false, reason: 'writer fence is not held' };
  }
  const intentMs = Date.parse(input.intentAt ?? '');
  const activityMs = Date.parse(input.activityObservedAt);
  const minimumIdleMs = input.minimumIdleMs ?? SCOREBOARD_OWNER_MIN_IDLE_MS;
  if (!Number.isFinite(intentMs) || !Number.isFinite(activityMs)) {
    return { ok: false, reason: 'owner intent or activity timestamp is unusable' };
  }
  if (activityMs < intentMs + minimumIdleMs) {
    return { ok: false, reason: 'owner invocation is inside its execution window' };
  }
  const measuredAt = input.measurement.databaseObservedAt ?? input.measurement.measuredAt;
  if (typeof measuredAt !== 'string' || !Number.isFinite(Date.parse(measuredAt)) || Date.parse(measuredAt) <= activityMs) {
    return { ok: false, reason: 'measurement was not taken after the owner session was observed idle' };
  }
  const nowMs = Date.parse(input.now);
  const recoveryNow = Number.isFinite(nowMs) ? new Date(Math.max(nowMs, Date.parse(measuredAt))).toISOString() : input.now;
  return assessStrandedRecovery({
    now: recoveryNow,
    invocationId: input.invocationId,
    writerId: input.writerId,
    boundBytes: input.boundBytes,
    expectedVersion: input.expectedVersion,
    inactiveAt: input.activityObservedAt,
    confirmSessionEnded: true,
    processTimedOut: false,
    measurement: { ...input.measurement, measuredAt },
    databaseSnapshotAt: input.activityObservedAt,
  });
}

function timestampOf(value: unknown): string | null {
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.toISOString();
  if (typeof value === 'string' && Number.isFinite(Date.parse(value))) return new Date(value).toISOString();
  return null;
}

/**
 * Longest wait for the writer lock. A blocking pg_advisory_lock has no client-side
 * bound, so one leaked lock used to hold the invocation until the 55s Lambda timeout.
 */
export const SCOREBOARD_WRITER_LOCK_WAIT_MS = 10_000;
const SCOREBOARD_WRITER_LOCK_POLL_MS = 500;

/** Polls pg_try_advisory_lock until it is granted or the wait expires. Never blocks in Postgres. */
export async function acquireScoreboardWriterLock(
  client: FenceClient,
  options: { waitMs?: number; pollMs?: number; sleep?: (ms: number) => Promise<void>; nowMs?: () => number } = {}
): Promise<boolean> {
  const waitMs = options.waitMs ?? SCOREBOARD_WRITER_LOCK_WAIT_MS;
  const pollMs = options.pollMs ?? SCOREBOARD_WRITER_LOCK_POLL_MS;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const nowMs = options.nowMs ?? Date.now;
  const deadline = nowMs() + waitMs;
  for (;;) {
    const attempt = await client.query('SELECT pg_try_advisory_lock($1::bigint) AS locked', [SCOREBOARD_WRITER_FENCE_KEY]);
    if (attempt.rows[0]?.locked === true) return true;
    if (nowMs() + pollMs > deadline) return false;
    await sleep(pollMs);
  }
}

async function unlock(client: FenceClient): Promise<void> {
  try {
    const result = await client.query('SELECT pg_advisory_unlock($1::bigint) AS unlocked', [SCOREBOARD_WRITER_FENCE_KEY]);
    if (result.rows[0]?.unlocked === true) return;
    // The lock was not held by this backend session. Through a transaction-mode
    // pooler the lock and unlock can run on different backends and the lock leaks.
    console.warn(JSON.stringify({ event: 'scoreboard_fence_unlock_missed', reason: 'lock not held by this session' }));
  } catch {
    console.warn(JSON.stringify({ event: 'scoreboard_fence_unlock_missed', reason: 'unlock query failed' }));
  }
}

/**
 * One attempt to prove the named owner is not in the scoreboard critical section.
 * The caller unlocks `release` after the measurement and the conditional ledger update.
 */
export async function proveScoreboardOwnerIdle(
  pool: FencePool,
  hold: { invocationId: string; intentAt?: string }
): Promise<{ ok: true; activityObservedAt: string; release: () => Promise<void> } | { ok: false; reason: string }> {
  const intentMs = Date.parse(hold.intentAt ?? '');
  if (!Number.isFinite(intentMs)) return { ok: false, reason: 'owner intent or activity timestamp is unusable' };
  const client = await pool.connect();
  let locked = false;
  const release = async () => {
    if (locked) {
      locked = false;
      await unlock(client);
    }
    client.release?.();
  };
  try {
    await client.query(`SELECT set_config('application_name', $1, false)`, [
      reservationApplicationName(SCOREBOARD_WRITER_ID, 'recovery'),
    ]);
    const attempt = await client.query('SELECT pg_try_advisory_lock($1::bigint) AS locked', [SCOREBOARD_WRITER_FENCE_KEY]);
    locked = attempt.rows[0]?.locked === true;
    if (!locked) {
      await release();
      return { ok: false, reason: 'writer fence is not held' };
    }
    const observed = await client.query('SELECT clock_timestamp() AS observed_at');
    const activityObservedAt = timestampOf(observed.rows[0]?.observed_at);
    if (activityObservedAt == null) {
      await release();
      return { ok: false, reason: 'owner intent or activity timestamp is unusable' };
    }
    if (Date.parse(activityObservedAt) < intentMs + SCOREBOARD_OWNER_MIN_IDLE_MS) {
      await release();
      return { ok: false, reason: 'owner invocation is inside its execution window' };
    }
    const sessions = await client.query(
      'SELECT count(*)::int AS sessions FROM pg_stat_activity WHERE application_name = $1',
      [reservationApplicationName(SCOREBOARD_WRITER_ID, hold.invocationId)]
    );
    const count = Number(sessions.rows[0]?.sessions ?? 1);
    if (!Number.isInteger(count) || count > 0) {
      await release();
      return { ok: false, reason: 'owner session is still connected' };
    }
    return {
      ok: true,
      activityObservedAt,
      release,
    };
  } catch {
    await release().catch(() => undefined);
    return { ok: false, reason: 'writer fence is not held' };
  }
}

type IdleProof =
  | { ok: false; reason: string }
  | { ok: true; activityObservedAt: string; release?: () => Promise<void> };

/**
 * At most one conditional release of this writer's oldest other active hold.
 * A failed release returns. It is not retried. Another writer's hold is left in place.
 */
export async function releaseOneIdleScoreboardHold(input: {
  reservations: StorageReservationStore;
  currentInvocationId: string;
  now: Date;
  measure: () => Promise<AdmissionMeasurement>;
  prove: (hold: { invocationId: string; intentAt?: string; inWrite?: boolean }) => Promise<IdleProof>;
}): Promise<{ released: boolean; reason?: string }> {
  if (!input.reservations.readLedger) return { released: false, reason: 'reservation ledger cannot be read' };
  const seen = await input.reservations.readLedger();
  const candidates = Object.entries(seen.ledger.active)
    .filter(([id, hold]) => hold.writerId === SCOREBOARD_WRITER_ID && id !== input.currentInvocationId)
    .sort((left, right) => Date.parse(left[1].intentAt ?? '') - Date.parse(right[1].intentAt ?? ''));
  const oldest = candidates[0];
  if (!oldest) return { released: false };
  const [invocationId, hold] = oldest;
  const proof = await input.prove({ invocationId, intentAt: hold.intentAt, inWrite: hold.inWrite });
  if (!proof.ok) return { released: false, reason: proof.reason };
  try {
    let measurement: AdmissionMeasurement;
    try {
      measurement = await input.measure();
    } catch {
      return { released: false, reason: 'recovery measurement is missing, incomplete, or untrusted' };
    }
    const assessed = assessIdleOwnerRecovery({
      now: input.now.toISOString(),
      invocationId,
      writerId: SCOREBOARD_WRITER_ID,
      boundBytes: hold.boundBytes,
      expectedVersion: seen.version,
      intentAt: hold.intentAt,
      inWrite: hold.inWrite,
      writerLockHeld: true,
      ownerSessionAbsent: true,
      activityObservedAt: proof.activityObservedAt,
      measurement,
    });
    if (!assessed.ok) return { released: false, reason: assessed.reason };
    const measuredAt = measurement.databaseObservedAt ?? measurement.measuredAt ?? '';
    const released = await input.reservations.releaseStranded({
      now: new Date(Math.max(input.now.getTime(), Date.parse(measuredAt) || 0)).toISOString(),
      invocationId,
      writerId: SCOREBOARD_WRITER_ID,
      boundBytes: hold.boundBytes,
      expectedVersion: seen.version,
      inactiveAt: proof.activityObservedAt,
      confirmSessionEnded: true,
      processTimedOut: false,
      measurement: { ...measurement, measuredAt },
      databaseSnapshotAt: proof.activityObservedAt,
    });
    if (!released.ok) return { released: false, reason: released.reason };
    return { released: true };
  } finally {
    await proof.release?.();
  }
}

/**
 * Holds the scoreboard lock for the write that follows.
 * The body runs only while this invocation is still the active owner.
 */
export async function withScoreboardWriterFence<T>(
  pool: FencePool,
  invocationId: string,
  ownerStillActive: () => Promise<boolean>,
  body: (client: FenceClient) => Promise<T>
): Promise<{ ok: true; value: T } | { ok: false; reason: string }> {
  const client = await pool.connect();
  let locked = false;
  try {
    await client.query(`SELECT set_config('application_name', $1, false)`, [
      reservationApplicationName(SCOREBOARD_WRITER_ID, invocationId),
    ]);
    locked = await acquireScoreboardWriterLock(client);
    if (!locked) {
      return { ok: false, reason: 'writer fence is busy; lock wait expired' };
    }
    if (!(await ownerStillActive())) {
      return { ok: false, reason: 'reservation owner changed before the write' };
    }
    return { ok: true, value: await body(client) };
  } finally {
    if (locked) await unlock(client);
    client.release?.();
  }
}
