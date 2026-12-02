import { describe, expect, it, vi } from 'vitest';

import { createMemoryAcqLedgerWriter } from '@/lib/acquisition/ledger-pg';
import { etYmd, shiftEtYmd } from '@/lib/games/status-sync-query';
import { CLUSTER_HALT_BYTES } from '@/lib/ops/storage-budget';
import { MemoryStorageReservationStore, type AdmissionMeasurement } from '@/lib/ops/storage-admission';
import { SCOREBOARD_PHYSICAL_GROWTH_BOUND_BYTES } from '@/lib/ops/storage-growth-bounds';
import { runLambdaScoreboard } from '@/lib/scoreboard/lambda';
import { createMemoryScoreboardStore, createPgScoreboardStore } from '@/lib/scoreboard/store';
import type { StoredScoreboardGame } from '@/lib/scoreboard/contract';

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

const FRESH = '2026-12-02T23:00:00.000Z';

function measurement(over: Partial<AdmissionMeasurement> = {}): AdmissionMeasurement {
  return {
    clusterBytes: 318_566_577,
    measuredAt: FRESH,
    source: 'scoreboard-collector:pg_database',
    valid: true,
    complete: true,
    databaseObservedAt: FRESH,
    ...over,
  };
}

function game(now: Date, over: Partial<StoredScoreboardGame> = {}): StoredScoreboardGame {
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
    ...over,
  };
}

function harness(now: Date) {
  const calls: string[] = [];
  const store = createMemoryScoreboardStore();
  const ledger = createMemoryAcqLedgerWriter();
  const reservations = new MemoryStorageReservationStore();
  const release = vi.spyOn(reservations, 'releaseStranded');
  let measured = false;
  let readsBeforeMeasure = 0;
  let measures = 0;
  const loadGames = store.loadGames.bind(store);
  const loadLast = store.loadLastGamesRequestAt.bind(store);
  const upsert = store.upsertGames.bind(store);
  const record = store.recordGamesRequest.bind(store);
  const insert = ledger.insertRow.bind(ledger);
  store.loadGames = async (...args) => {
    if (!measured) readsBeforeMeasure += 1;
    return loadGames(...args);
  };
  store.loadLastGamesRequestAt = async (...args) => {
    if (!measured) readsBeforeMeasure += 1;
    return loadLast(...args);
  };
  store.upsertGames = async (...args) => {
    calls.push('upsert');
    return upsert(...args);
  };
  store.recordGamesRequest = async (...args) => {
    calls.push('record');
    return record(...args);
  };
  ledger.insertRow = async (row) => {
    calls.push('ledger');
    return insert(row);
  };
  const fetch = vi.fn(async () => {
    calls.push('fetch');
    return {
      status: 200,
      ok: true,
      json: { data: [], meta: { next_cursor: null } },
      acquisition: { requestIds: ['req-live'], archiveStatuses: ['ARCHIVED' as const], s3Keys: ['k'], blockedReason: null },
    };
  });
  const measureCluster = vi.fn(async () => {
    measures += 1;
    measured = true;
    calls.push('measure');
    const at = new Date(now.getTime() + measures * 1000).toISOString();
    return measurement({
      measuredAt: at,
      databaseObservedAt: at,
      clusterBytes: 318_566_577 + measures - 1,
    });
  });
  return {
    calls,
    store,
    ledger,
    reservations,
    release,
    fetch,
    measureCluster,
    readsBeforeMeasure: () => readsBeforeMeasure,
    run(extra: { invocationId?: string; clusterBytes?: number; measuredAt?: string } = {}) {
      if (extra.clusterBytes != null || extra.measuredAt != null) {
        measureCluster.mockImplementation(async () => {
          measured = true;
          calls.push('measure');
          return measurement({
            clusterBytes: extra.clusterBytes ?? 318_566_577,
            measuredAt: extra.measuredAt ?? new Date(now.getTime() + 1000).toISOString(),
          });
        });
      }
      return runLambdaScoreboard({
        env: LIVE,
        now,
        store,
        ledger,
        fetch: { games: fetch, liveBox: fetch },
        invocationId: extra.invocationId ?? 'tick-1',
        reservations,
        measureCluster,
      });
    },
  };
}

function remember(store: ReturnType<typeof createMemoryScoreboardStore>, at: string) {
  store.gamesRequests.set('preseason', { at, requestId: 'prev' });
}

describe('scoreboard checked-out client', () => {
  it('writes on the fenced client without connecting or releasing it', async () => {
    const queries: string[] = [];
    let released = false;
    const client = {
      async connect() {
        throw new Error('Client has already been connected. You cannot reuse a client.');
      },
      release() {
        released = true;
      },
      async query(sql: string) {
        queries.push(sql);
        return { rows: [] };
      },
    };
    await expect(createPgScoreboardStore(client).upsertGames([])).resolves.toBe(0);
    expect(queries).toEqual(['BEGIN', 'COMMIT']);
    expect(released).toBe(false);
  });
});

describe('scoreboard admission order', () => {
  const now = new Date('2026-12-02T23:00:00.000Z');

  it('does not reserve while another scoreboard hold is active', async () => {
    const h = harness(now);
    const reserved = await h.reservations.reserve({
      invocationId: 'previous',
      writerId: 'scoreboard-collector',
      operation: 'scoreboard',
      boundBytes: SCOREBOARD_PHYSICAL_GROWTH_BOUND_BYTES,
      roomBytes: SCOREBOARD_PHYSICAL_GROWTH_BOUND_BYTES,
      measurementAt: FRESH,
    });
    expect(reserved.ok).toBe(true);
    const result = await h.run();
    expect(result).toMatchObject({ status: 'success', reason: 'another scoreboard reservation is still active', bdlRequests: 0 });
    expect(h.fetch).not.toHaveBeenCalled();
    expect(h.measureCluster).not.toHaveBeenCalled();
    expect(h.reservations.snapshot().active['tick-1']).toBeUndefined();
    expect(h.reservations.snapshot().active.previous?.boundBytes).toBe(SCOREBOARD_PHYSICAL_GROWTH_BOUND_BYTES);
  });

  it('retains the one reservation when the scoreboard write throws', async () => {
    const h = harness(now);
    h.store.upsertGames = async () => {
      throw new Error('Client has already been connected. You cannot reuse a client.');
    };
    const result = await h.run();
    expect(result.status).toBe('failed');
    expect(result.reason).toContain('already been connected');
    expect(h.reservations.snapshot().active['tick-1']).toBeDefined();
    expect(h.reservations.snapshot().settled['tick-1']).toBeUndefined();
    const second = await h.run({ invocationId: 'tick-2' });
    expect(second).toMatchObject({ status: 'success', reason: 'another scoreboard reservation is still active' });
    expect(h.reservations.snapshot().active['tick-2']).toBeUndefined();
  });

  it('returns not_due before admission when capacity would refuse the tick', async () => {
    const h = harness(now);
    remember(h.store, new Date(now.getTime() - 60 * 60_000).toISOString());
    const result = await h.run({ clusterBytes: CLUSTER_HALT_BYTES });
    expect(result).toMatchObject({ status: 'success', reason: 'not_due', bdlRequests: 0 });
    expect(result.seasonTypes[0]?.plan).toBe('no_games_discovery_not_due');
    expect(h.measureCluster).not.toHaveBeenCalled();
    expect(h.fetch).not.toHaveBeenCalled();
    expect(h.calls).toEqual([]);
    expect(h.readsBeforeMeasure()).toBe(2);
    expect(h.reservations.snapshot().protectedBytes).toBe(0);
    expect(h.release).not.toHaveBeenCalled();
  });

  it('still refuses a due tick when the cluster is at the halt, and does not fetch', async () => {
    const h = harness(now);
    const result = await h.run({ clusterBytes: CLUSTER_HALT_BYTES });
    expect(result.status).toBe('failed');
    expect(result.reason).toContain('450,000,000');
    expect(result.bdlRequests).toBe(0);
    expect(h.measureCluster).toHaveBeenCalledOnce();
    expect(h.fetch).not.toHaveBeenCalled();
    expect(h.calls).toEqual(['measure']);
    expect(h.reservations.snapshot().active['tick-1']).toBeUndefined();
    expect(h.release).not.toHaveBeenCalled();
  });

  it('refuses a due tick when an existing reservation leaves no room, and leaves that reservation in place', async () => {
    const h = harness(now);
    const room = 1_000_000;
    const occupant = await h.reservations.reserve({
      invocationId: 'occupant',
      writerId: 'game-status-sync',
      operation: 'game_status',
      boundBytes: room,
      roomBytes: room,
      measurementAt: FRESH,
    });
    expect(occupant.ok).toBe(true);
    h.measureCluster.mockImplementation(async () => {
      h.calls.push('measure');
      return measurement({
        clusterBytes: CLUSTER_HALT_BYTES - SCOREBOARD_PHYSICAL_GROWTH_BOUND_BYTES - room,
        measuredAt: new Date(now.getTime() + 1000).toISOString(),
      });
    });
    const result = await h.run();
    expect(result.status).toBe('failed');
    expect(result.reason).toBe('reserved capacity leaves no room for this write');
    expect(h.fetch).not.toHaveBeenCalled();
    expect(h.reservations.snapshot().active.occupant?.boundBytes).toBe(room);
    expect(h.reservations.snapshot().active['tick-1']).toBeUndefined();
    expect(h.release).not.toHaveBeenCalled();
  });

  it('polls a changing live game only after a reservation, and skips the quiet backoff', async () => {
    const live = harness(now);
    live.store.games.set('9001', game(now, { lastChangedAt: now.toISOString() }));
    remember(live.store, new Date(now.getTime() - 2 * 60_000).toISOString());
    const polled = await live.run();
    expect(polled.status).toBe('success');
    expect(polled.bdlRequests).toBeGreaterThan(0);
    expect(live.calls.indexOf('measure')).toBeLessThan(live.calls.indexOf('fetch'));
    expect(live.reservations.snapshot().settled['tick-1']?.boundBytes).toBe(SCOREBOARD_PHYSICAL_GROWTH_BOUND_BYTES);
    expect(live.release).not.toHaveBeenCalled();

    const quiet = harness(now);
    quiet.store.games.set(
      '9001',
      game(now, { lastChangedAt: new Date(now.getTime() - 20 * 60_000).toISOString() })
    );
    remember(quiet.store, new Date(now.getTime() - 30_000).toISOString());
    const skipped = await quiet.run();
    expect(skipped).toMatchObject({ status: 'success', reason: 'not_due', bdlRequests: 0 });
    expect(skipped.seasonTypes[0]?.plan).toBe('active_games_not_due');
    expect(quiet.measureCluster).not.toHaveBeenCalled();
    expect(quiet.fetch).not.toHaveBeenCalled();

    const quietDue = harness(now);
    quietDue.store.games.set(
      '9001',
      game(now, { lastChangedAt: new Date(now.getTime() - 20 * 60_000).toISOString() })
    );
    remember(quietDue.store, new Date(now.getTime() - 3 * 60_000).toISOString());
    const again = await quietDue.run({ clusterBytes: CLUSTER_HALT_BYTES });
    expect(again.status).toBe('failed');
    expect(quietDue.fetch).not.toHaveBeenCalled();
    expect(quietDue.measureCluster).toHaveBeenCalledOnce();
  });

  it('treats a missing slate as discovery and a failed read as a failure, not as a finished slate', async () => {
    const recent = harness(now);
    remember(recent.store, new Date(now.getTime() - 60 * 60_000).toISOString());
    const idle = await recent.run();
    expect(idle.reason).toBe('not_due');
    expect(recent.measureCluster).not.toHaveBeenCalled();

    const stale = harness(now);
    remember(stale.store, new Date(now.getTime() - 4 * 60 * 60_000).toISOString());
    const rediscovery = await stale.run({ clusterBytes: CLUSTER_HALT_BYTES });
    expect(rediscovery.status).toBe('failed');
    expect(stale.measureCluster).toHaveBeenCalledOnce();
    expect(stale.fetch).not.toHaveBeenCalled();

    const broken = harness(now);
    broken.store.loadGames = async () => {
      throw new Error('display read failed');
    };
    const failed = await broken.run();
    expect(failed).toMatchObject({
      status: 'failed',
      reason: 'schedule read failed; refusing to treat the slate as idle',
      bdlRequests: 0,
    });
    expect(broken.measureCluster).not.toHaveBeenCalled();
    expect(broken.fetch).not.toHaveBeenCalled();
    expect(broken.reservations.snapshot().protectedBytes).toBe(0);
  });

  it('does not reserve or fetch on a duplicate not-due invocation', async () => {
    const h = harness(now);
    remember(h.store, new Date(now.getTime() - 30 * 60_000).toISOString());
    const first = await h.run({ invocationId: 'dup' });
    const second = await h.run({ invocationId: 'dup-2' });
    expect(second).toMatchObject({ status: first.status, reason: first.reason, bdlRequests: 0, seasonTypes: first.seasonTypes });
    expect(h.measureCluster).not.toHaveBeenCalled();
    expect(h.fetch).not.toHaveBeenCalled();
    expect(h.reservations.snapshot().protectedBytes).toBe(0);
  });

  it('does not fetch again when the same due invocation is already settled', async () => {
    const h = harness(now);
    const first = await h.run({ invocationId: 'same' });
    expect(first.status).toBe('success');
    const fetches = h.fetch.mock.calls.length;
    const through = new Date(now.getTime() + 2_000).toISOString();
    h.measureCluster.mockImplementation(async () => {
      h.calls.push('measure');
      return measurement({ measuredAt: through, databaseObservedAt: through, clusterBytes: 318_566_578 });
    });
    h.store.gamesRequests.clear();
    const second = await h.run({ invocationId: 'same' });
    expect(second).toMatchObject({ status: 'success', reason: 'invocation already settled this reservation', bdlRequests: 0 });
    expect(h.fetch.mock.calls.length).toBe(fetches);
    expect(h.release).not.toHaveBeenCalled();
  });

  it('keeps one-minute polling for overtime after midnight and skips a duplicate inside that minute', async () => {
    const late = new Date('2026-12-03T05:30:00.000Z');
    const yesterday = shiftEtYmd(etYmd(late), -1);
    const due = harness(late);
    due.store.games.set(
      '9001',
      game(late, {
        etDate: yesterday,
        scheduledTip: '2026-12-03T04:00:00.000Z',
        lifecycle: 'overtime',
        overtimePeriods: 1,
        period: 5,
        lastChangedAt: late.toISOString(),
      })
    );
    remember(due.store, new Date(late.getTime() - 90_000).toISOString());
    const polled = await due.run();
    expect(polled.status).toBe('success');
    expect(polled.seasonTypes[0]?.plan).toBe('active_game_due');
    expect(due.fetch).toHaveBeenCalled();

    const inside = harness(late);
    inside.store.games.set(
      '9001',
      game(late, {
        etDate: yesterday,
        scheduledTip: '2026-12-03T04:00:00.000Z',
        lifecycle: 'overtime',
        overtimePeriods: 1,
        lastChangedAt: late.toISOString(),
      })
    );
    remember(inside.store, new Date(late.getTime() - 20_000).toISOString());
    const skipped = await inside.run();
    expect(skipped).toMatchObject({ status: 'success', reason: 'not_due', bdlRequests: 0 });
    expect(skipped.seasonTypes[0]?.plan).toBe('active_games_not_due');
    expect(inside.measureCluster).not.toHaveBeenCalled();
    expect(inside.release).not.toHaveBeenCalled();
  });

  it('refuses a due tick whose cluster measurement is stale, without fetching', async () => {
    const h = harness(now);
    const result = await h.run({ measuredAt: '2026-12-02T20:00:00.000Z' });
    expect(result.status).toBe('failed');
    expect(result.reason).toMatch(/60 minutes|stale/);
    expect(h.fetch).not.toHaveBeenCalled();
    expect(h.calls.filter((call) => call === 'ledger' || call === 'upsert' || call === 'record')).toEqual([]);
    expect(h.release).not.toHaveBeenCalled();
  });
});
