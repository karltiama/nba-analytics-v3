import { describe, expect, it, vi } from 'vitest';

import { createMemoryAcqLedgerWriter } from '@/lib/acquisition/ledger-pg';
import { etYmd } from '@/lib/games/status-sync-query';
import {
  MemoryStorageReservationStore,
  admitPersistentWrite,
  type AdmissionMeasurement,
} from '@/lib/ops/storage-admission';
import {
  acquireScoreboardWriterLock,
  assessIdleOwnerRecovery,
  proveScoreboardOwnerIdle,
  withScoreboardWriterFence,
  reservationApplicationName,
  type FenceClient,
  type FencePool,
} from '@/lib/ops/storage-reservation-fence';
import { CLUSTER_HALT_BYTES } from '@/lib/ops/storage-budget';
import { SCOREBOARD_PHYSICAL_GROWTH_BOUND_BYTES } from '@/lib/ops/storage-growth-bounds';
import { runLambdaScoreboard } from '@/lib/scoreboard/lambda';
import { createMemoryScoreboardStore } from '@/lib/scoreboard/store';
import type { StoredScoreboardGame } from '@/lib/scoreboard/contract';

const INTENT = '2026-12-02T18:00:00.000Z';
const ACTIVITY = '2026-12-02T20:00:00.000Z';
const MEASURED = '2026-12-02T20:30:00.000Z';
const NOW = new Date('2026-12-02T20:40:00.000Z');

function measurement(over: Partial<AdmissionMeasurement> = {}): AdmissionMeasurement {
  return {
    clusterBytes: 318_566_577,
    measuredAt: MEASURED,
    databaseObservedAt: MEASURED,
    source: 'scoreboard-collector:pg_database',
    valid: true,
    complete: true,
    ...over,
  };
}

function proof(over: Partial<Parameters<typeof assessIdleOwnerRecovery>[0]> = {}) {
  return assessIdleOwnerRecovery({
    now: NOW.toISOString(),
    invocationId: 'old-scoreboard',
    writerId: 'scoreboard-collector',
    boundBytes: 1_000,
    expectedVersion: 4,
    intentAt: INTENT,
    inWrite: false,
    writerLockHeld: true,
    ownerSessionAbsent: true,
    activityObservedAt: ACTIVITY,
    measurement: measurement(),
    ...over,
  });
}

describe('idle owner recovery gate', () => {
  it('rejects a timeout or an inWrite false flag when the fence is not held', () => {
    expect(proof({ writerLockHeld: false, ownerSessionAbsent: false, processTimedOut: true }).ok).toBe(false);
    expect(proof({ writerLockHeld: false, ownerSessionAbsent: false, processTimedOut: true })).toMatchObject({
      reason: 'a process timeout is not proof that database writes have stopped',
    });
    expect(proof({ writerLockHeld: false, ownerSessionAbsent: true, inWrite: false })).toMatchObject({
      reason: 'inWrite false is not proof that the owner has stopped',
    });
    expect(proof({ writerLockHeld: true, ownerSessionAbsent: false, inWrite: true })).toMatchObject({
      reason: 'writer fence is not held',
    });
  });

  it('rejects a connected owner, a young hold, and a measurement that does not follow the idle proof', () => {
    expect(proof({ activityObservedAt: '2026-12-02T18:00:30.000Z' })).toMatchObject({
      reason: 'owner invocation is inside its execution window',
    });
    expect(
      proof({ measurement: measurement({ databaseObservedAt: ACTIVITY, measuredAt: ACTIVITY }) })
    ).toMatchObject({
      reason: 'measurement was not taken after the owner session was observed idle',
    });
    expect(proof({ measurement: measurement({ valid: false }) }).ok).toBe(false);
    expect(proof()).toEqual({ ok: true });
  });
});

function fakePool(script: {
  locked?: boolean;
  observedAt?: string;
  sessions?: number;
  unlocked?: boolean;
}): { pool: FencePool; client: FenceClient; queries: Array<{ sql: string; values?: readonly unknown[] }> } {
  const queries: Array<{ sql: string; values?: readonly unknown[] }> = [];
  const client: FenceClient = {
    query: async (sql, values) => {
      queries.push({ sql, values });
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: script.locked !== false }] };
      if (sql.includes('pg_advisory_unlock')) return { rows: [{ unlocked: script.unlocked !== false }] };
      if (sql.includes('clock_timestamp')) return { rows: [{ observed_at: script.observedAt ?? ACTIVITY }] };
      if (sql.includes('pg_stat_activity')) return { rows: [{ sessions: script.sessions ?? 0 }] };
      return { rows: [] };
    },
    release: vi.fn(),
  };
  return { pool: { connect: async () => client }, client, queries };
}

describe('scoreboard writer fence proof', () => {
  it('does not treat a busy lock, a live session, or a young invocation as idle', async () => {
    const busy = fakePool({ locked: false });
    await expect(proveScoreboardOwnerIdle(busy.pool, { invocationId: 'old', intentAt: INTENT })).resolves.toMatchObject({
      reason: 'writer fence is not held',
    });
    expect(busy.client.release).toHaveBeenCalled();

    const live = fakePool({ sessions: 1 });
    await expect(proveScoreboardOwnerIdle(live.pool, { invocationId: 'old', intentAt: INTENT })).resolves.toMatchObject({
      reason: 'owner session is still connected',
    });
    expect(live.queries.some((query) => query.sql.includes('pg_advisory_unlock'))).toBe(true);

    const young = fakePool({ observedAt: '2026-12-02T18:00:10.000Z' });
    await expect(proveScoreboardOwnerIdle(young.pool, { invocationId: 'old', intentAt: INTENT })).resolves.toMatchObject({
      reason: 'owner invocation is inside its execution window',
    });
  });

  it('keeps the lock after an idle proof until the caller releases it', async () => {
    const idle = fakePool({});
    const proved = await proveScoreboardOwnerIdle(idle.pool, { invocationId: 'old-scoreboard', intentAt: INTENT });
    expect(proved.ok).toBe(true);
    if (!proved.ok) return;
    expect(idle.queries.some((query) => query.sql.includes('pg_advisory_unlock'))).toBe(false);
    expect(idle.queries.some((query) => query.values?.includes(reservationApplicationName('scoreboard-collector', 'old-scoreboard')))).toBe(
      true
    );
    await proved.release();
    expect(idle.queries.some((query) => query.sql.includes('pg_advisory_unlock'))).toBe(true);
    expect(idle.client.release).toHaveBeenCalled();
  });
});

const LIVE = {
  DATA_MODE: 'live_api',
  OFFSEASON_MODE: '0',
  CRON_DRY_RUN: '0',
  LIVE_INGESTION_ENABLED: '1',
  SCOREBOARD_COLLECT_PRESEASON: '1',
  SCOREBOARD_TARGET_SEASON: '2026',
  BALLDONTLIE_API_KEY: 'test-not-a-real-key',
  NBA_RAW_PREFIX: 'raw',
  BDL_RATE_LIMIT_BACKEND: 'memory',
};

function liveGame(now: Date): StoredScoreboardGame {
  const at = now.toISOString();
  return {
    gameId: '9001',
    season: 2026,
    seasonType: 'preseason',
    seasonTypeSource: 'request_season_type',
    etDate: etYmd(now),
    scheduledTip: at,
    homeTeamId: '1',
    homeAbbr: 'BOS',
    homeName: null,
    homeScore: 10,
    visitorTeamId: '2',
    visitorAbbr: 'NYK',
    visitorName: null,
    visitorScore: 8,
    providerStatus: null,
    providerStatusState: null,
    period: 2,
    clock: '5:00',
    overtimePeriods: 0,
    lifecycle: 'live',
    gamesRequestId: 'req-prev',
    firstObservedAt: at,
    lastObservedAt: at,
    lastChangedAt: at,
    terminalConfirmations: 0,
    finalObservedAt: null,
    pollingState: 'active',
    boxCompleteness: 'live_partial',
    boxRequestId: null,
    boxObservedAt: null,
    finalBoxAttempts: 0,
  };
}

function fetched() {
  return {
    status: 200,
    ok: true,
    json: { data: [], meta: { next_cursor: null } },
    acquisition: { requestIds: ['req-live'], archiveStatuses: ['ARCHIVED' as const], s3Keys: ['k'], blockedReason: null },
  };
}

async function seedHold(
  store: MemoryStorageReservationStore,
  invocationId: string,
  writerId: string,
  inWrite: boolean,
  boundBytes = 1_000
) {
  const admitted = await admitPersistentWrite({
    writerId,
    kind: writerId === 'game-status-sync' ? 'game_status' : 'scoreboard',
    invocationId,
    now: INTENT,
    measurement: measurement({ measuredAt: INTENT, databaseObservedAt: INTENT }),
    physicalGrowthBoundBytes: boundBytes,
    tables: ['display.scoreboard_games'],
    reservations: store,
  });
  expect(admitted.allowed).toBe(true);
  const noted = await store.noteWriteIntent({
    invocationId,
    writerId,
    boundBytes,
    intentAt: INTENT,
    inWrite,
  });
  expect(noted.ok).toBe(true);
}

describe('scoreboard abandoned-hold recovery', () => {
  it('releases one idle scoreboard hold, leaves another writer reserved, and does not retry a failed release', async () => {
    const reservations = new MemoryStorageReservationStore();
    await seedHold(reservations, 'old-scoreboard', 'scoreboard-collector', false);
    await seedHold(reservations, 'status-sync', 'game-status-sync', true);
    const release = vi.spyOn(reservations, 'releaseStranded');
    const store = createMemoryScoreboardStore();
    await store.upsertGames([liveGame(NOW)]);
    await store.recordGamesRequest('preseason', new Date(NOW.getTime() - 90_000).toISOString());
    let reads = 0;
    const measureCluster = async () => {
      reads += 1;
      const at = new Date(Date.parse(MEASURED) + reads * 1000).toISOString();
      return measurement({ measuredAt: at, databaseObservedAt: at, clusterBytes: 318_566_577 + reads });
    };
    const result = await runLambdaScoreboard({
      env: LIVE,
      now: NOW,
      store,
      ledger: createMemoryAcqLedgerWriter(),
      fetch: { games: async () => fetched(), liveBox: async () => fetched() },
      invocationId: 'new-scoreboard',
      reservations,
      measureCluster,
      ownerIdleProof: async () => ({ ok: true, activityObservedAt: ACTIVITY }),
      ownerFence: async () => ({ ok: true }),
    });
    expect(release).toHaveBeenCalledTimes(1);
    expect(reservations.snapshot().active['old-scoreboard']).toBeUndefined();
    expect(reservations.snapshot().settled['status-sync'] ?? reservations.snapshot().active['status-sync']).toMatchObject({
      boundBytes: 1_000,
      writerId: 'game-status-sync',
    });
    expect(result.status).toBe('success');

    release.mockClear();
    await runLambdaScoreboard({
      env: LIVE,
      now: new Date(NOW.getTime() + 60_000),
      store,
      ledger: createMemoryAcqLedgerWriter(),
      fetch: { games: async () => fetched(), liveBox: async () => fetched() },
      invocationId: 'newer-scoreboard',
      reservations,
      measureCluster,
      ownerIdleProof: async () => ({ ok: true, activityObservedAt: ACTIVITY }),
      ownerFence: async () => ({ ok: true }),
    });
    expect(release).not.toHaveBeenCalled();
  });

  it('keeps a live owner reserved when a second invocation has no room', async () => {
    const reservations = new MemoryStorageReservationStore();
    await seedHold(reservations, 'old-scoreboard', 'scoreboard-collector', true, SCOREBOARD_PHYSICAL_GROWTH_BOUND_BYTES);
    const release = vi.spyOn(reservations, 'releaseStranded');
    const store = createMemoryScoreboardStore();
    await store.upsertGames([liveGame(NOW)]);
    await store.recordGamesRequest('preseason', new Date(NOW.getTime() - 90_000).toISOString());
    let fetches = 0;
    const blocked = await runLambdaScoreboard({
      env: LIVE,
      now: NOW,
      store,
      ledger: createMemoryAcqLedgerWriter(),
      fetch: {
        games: async () => {
          fetches += 1;
          return fetched();
        },
        liveBox: async () => fetched(),
      },
      invocationId: 'new-scoreboard',
      reservations,
      measureCluster: async () =>
        measurement({ clusterBytes: CLUSTER_HALT_BYTES - SCOREBOARD_PHYSICAL_GROWTH_BOUND_BYTES }),
      ownerIdleProof: async () => ({ ok: false, reason: 'owner session is still connected' }),
    });
    expect(release).not.toHaveBeenCalled();
    expect(reservations.snapshot().active['old-scoreboard']?.inWrite).toBe(true);
    expect(blocked.reason).toBe('reserved capacity leaves no room for this write');
    expect(fetches).toBe(0);
  });

  it('does not write after the owner fence changes, and does not retry a rejected release', async () => {
    const reservations = new MemoryStorageReservationStore();
    await seedHold(reservations, 'old-scoreboard', 'scoreboard-collector', false);
    const store = createMemoryScoreboardStore();
    await store.upsertGames([liveGame(NOW)]);
    await store.recordGamesRequest('preseason', new Date(NOW.getTime() - 90_000).toISOString());
    let fetches = 0;
    const changed = await runLambdaScoreboard({
      env: LIVE,
      now: NOW,
      store,
      ledger: createMemoryAcqLedgerWriter(),
      fetch: {
        games: async () => {
          fetches += 1;
          return fetched();
        },
        liveBox: async () => fetched(),
      },
      invocationId: 'fenced-out',
      reservations,
      measureCluster: async () => measurement(),
      ownerIdleProof: async () => ({ ok: false, reason: 'writer fence is not held' }),
      ownerFence: async () => ({ ok: false, reason: 'reservation owner changed before the write' }),
    });
    expect(changed.reason).toBe('reservation owner changed before the write');
    expect(fetches).toBe(0);
    expect(reservations.snapshot().active['old-scoreboard']).toBeDefined();

    const failing = vi.spyOn(reservations, 'releaseStranded').mockResolvedValue({
      ok: false,
      reason: 'ledger version does not match this reservation',
      protectedBytes: reservations.snapshot().protectedBytes,
    });
    await runLambdaScoreboard({
      env: LIVE,
      now: NOW,
      store,
      ledger: createMemoryAcqLedgerWriter(),
      fetch: { games: async () => fetched(), liveBox: async () => fetched() },
      invocationId: 'after-conflict',
      reservations,
      measureCluster: async () => measurement(),
      ownerIdleProof: async () => ({ ok: true, activityObservedAt: ACTIVITY }),
      ownerFence: async () => ({ ok: true }),
    });
    expect(failing).toHaveBeenCalledTimes(1);
    expect(reservations.snapshot().active['old-scoreboard']).toBeDefined();
  });

  it('does not recover during a not-due tick', async () => {
    const reservations = new MemoryStorageReservationStore();
    await seedHold(reservations, 'old-scoreboard', 'scoreboard-collector', false);
    const release = vi.spyOn(reservations, 'releaseStranded');
    const store = createMemoryScoreboardStore();
    await store.recordGamesRequest('preseason', new Date(NOW.getTime() - 60_000).toISOString());
    const result = await runLambdaScoreboard({
      env: LIVE,
      now: NOW,
      store,
      ledger: createMemoryAcqLedgerWriter(),
      fetch: { games: async () => fetched(), liveBox: async () => fetched() },
      reservations,
      measureCluster: async () => measurement(),
      ownerIdleProof: async () => ({ ok: true, activityObservedAt: ACTIVITY }),
    });
    expect(result.reason).toBe('not_due');
    expect(release).not.toHaveBeenCalled();
    expect(reservations.snapshot().active['old-scoreboard']?.boundBytes).toBe(1_000);
  });
});

describe('scoreboard writer lock wait', () => {
  function clock() {
    let now = 0;
    return { nowMs: () => now, sleep: async (ms: number) => void (now += ms) };
  }

  it('gives up after the bounded wait instead of blocking in Postgres', async () => {
    const busy = fakePool({ locked: false });
    const time = clock();
    const locked = await acquireScoreboardWriterLock(busy.client, { waitMs: 2_000, pollMs: 500, ...time });
    expect(locked).toBe(false);
    expect(time.nowMs()).toBeLessThanOrEqual(2_000);
    expect(busy.queries.every((query) => !/pg_advisory_lock\(/.test(query.sql))).toBe(true);
    expect(busy.queries.filter((query) => query.sql.includes('pg_try_advisory_lock')).length).toBe(5);
  });

  it('returns as soon as the lock is granted', async () => {
    const free = fakePool({ locked: true });
    expect(await acquireScoreboardWriterLock(free.client, clock())).toBe(true);
    expect(free.queries.filter((query) => query.sql.includes('pg_try_advisory_lock')).length).toBe(1);
  });

  it('refuses a busy fence without running the write, and returns the client', async () => {
    vi.useFakeTimers();
    try {
      const busy = fakePool({ locked: false });
      const body = vi.fn();
      const pending = withScoreboardWriterFence(busy.pool, 'inv-1', async () => true, body);
      await vi.runAllTimersAsync();
      const result = await pending;
      expect(result).toEqual({ ok: false, reason: 'writer fence is busy; lock wait expired' });
      expect(body).not.toHaveBeenCalled();
      expect(busy.client.release).toHaveBeenCalledTimes(1);
      expect(busy.queries.some((query) => query.sql.includes('pg_advisory_unlock'))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('runs the write under the lock and logs an unlock that did not release anything', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const leaky = fakePool({ locked: true, unlocked: false });
      const result = await withScoreboardWriterFence(leaky.pool, 'inv-2', async () => true, async () => 'wrote');
      expect(result).toEqual({ ok: true, value: 'wrote' });
      expect(leaky.queries.some((query) => query.sql.includes('pg_advisory_unlock'))).toBe(true);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('scoreboard_fence_unlock_missed'));
      expect(leaky.client.release).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });
});
