import { afterEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_CREDENTIAL_MODE ??= 'legacy';
  process.env.SUPABASE_DB_URL ??= 'postgres://invalid:invalid@127.0.0.1:1/none';
});
import { getPlayerPropsForExplorer } from '@/lib/betting/props-explorer-serving';
import { selectHistoricalPopulation } from '@/lib/historical/props-historical-selection';
import { discoverExactPointer, POINTER_DISCOVERY_MAX_KEYS } from '@/lib/historical/props-pointer-discovery';
import { MemoryPropsObjectStore, PropsArchiveError, type PropsObjectStore } from '@/lib/historical/props-observation-archive';
import { researchPointerKey } from '@/lib/historical/props-research-archive';
import {
  buildRestorationArtifact,
  CLOSING_COLUMNS,
  FIRST_SEEN_COLUMNS,
  SNAPSHOT_COLUMNS,
  type RestorationCell,
} from '@/lib/historical/props-source-restoration';
import { publishRestoration, restorationPointerKey } from '@/lib/historical/props-source-archive';
import { clearRestorationCache, restorationEvalRows } from '@/lib/historical/props-restoration-product';
import { finalizeHistoricalGame, type ArchivedPull } from '@/lib/historical/props-lifecycle';

function row(columns: readonly string[], values: Record<string, string | null>): RestorationCell[] {
  return columns.map((column) => values[column] ?? null);
}

const snapshot = row(SNAPSHOT_COLUMNS, {
  id: '1',
  game_id: '940001',
  player_id: '17',
  player_name: 'Neto',
  sportsbook: 'draftkings',
  prop_type: 'points',
  market_type: 'over_under',
  side: 'over',
  line_value: '20.5',
  odds_american: '-110',
  fetched_at: '2026-10-21 21:58:59.703+00',
});

const closing = row(CLOSING_COLUMNS, {
  game_id: '940001',
  player_id: '17',
  player_name: 'Neto',
  sportsbook: 'draftkings',
  prop_type: 'points',
  market_type: 'over_under',
  side: 'over',
  line_value: '20.5',
  odds_american: '-110',
  decision_at: '2026-10-21 23:00:00.125+00',
  game_start_time: '2026-10-22 00:00:00+00',
  materialized_at: '2026-10-22 01:00:00+00',
  decision_clock: null,
});

const firstSeen = row(FIRST_SEEN_COLUMNS, {
  game_id: '940001',
  player_id: '17',
  sportsbook: 'draftkings',
  prop_type: 'points',
  market_type: 'over_under',
  side: 'over',
  line_value: '20.5',
  first_seen_at: '2026-10-21 21:58:59.703+00',
  first_seen_clock: 'pre_tip',
  game_start_time: '2026-10-22 00:00:00+00',
  materialized_at: '2026-10-22 01:00:00+00',
});

function pointer(gameId: string): Buffer {
  return Buffer.from(JSON.stringify({ gameId }));
}

describe('one historical configuration', () => {
  afterEach(() => {
    clearRestorationCache();
    delete process.env.HISTORICAL_PROPS_SOURCE;
  });

  it('selects restoration, finalized, conflict, corrupt, and denied without treating denial as absence', async () => {
    const store = new MemoryPropsObjectStore();
    await store.putIfAbsent(restorationPointerKey('940001'), pointer('940001'), 'application/json');
    await store.putIfAbsent(researchPointerKey('940002'), pointer('940002'), 'application/json');
    await store.putIfAbsent(restorationPointerKey('940003'), pointer('940003'), 'application/json');
    await store.putIfAbsent(researchPointerKey('940003'), pointer('940003'), 'application/json');
    await store.putIfAbsent(researchPointerKey('940004'), Buffer.from('{'), 'application/json');
    expect(await selectHistoricalPopulation(store, '940001')).toBe('restoration');
    expect(await selectHistoricalPopulation(store, '940002')).toBe('finalized');
    expect(await selectHistoricalPopulation(store, '940003')).toBe('conflict');
    expect(await selectHistoricalPopulation(store, '940004')).toBe('corrupt');
    expect(await selectHistoricalPopulation(store, '940005')).toBe('missing');
    const denied: PropsObjectStore = {
      ...store,
      async get(key, maxBytes) {
        if (key === researchPointerKey('940006')) throw new PropsArchiveError('not_covered', 'denied');
        return store.get(key, maxBytes);
      },
    };
    expect(await selectHistoricalPopulation(denied, '940006')).toBe('denied');
  });

  it('serves a restoration game and keeps a null decision clock in the same configuration', async () => {
    process.env.HISTORICAL_PROPS_SOURCE = 's3_historical';
    const store = new MemoryPropsObjectStore();
    const artifact = buildRestorationArtifact({ gameId: '940001', snapshots: [snapshot], closing: [closing], firstSeen: [firstSeen] });
    await publishRestoration(store, artifact, { coverageComplete: false });
    const served = await getPlayerPropsForExplorer({
      dateEt: '2026-10-21',
      gameId: '940001',
      limit: 25,
      offset: 0,
      marketType: 'over_under',
      restorationStore: store,
    });
    expect(served.sourceTable).toBe('s3.props_source_restoration');
    expect(served.rows[0]?.lineValue).toBe(20.5);
    expect(served.historicalProvenance?.sourceCoverage).toBe('unavailable');
    expect(served.rows[0]?.movementAvailability).toBe('calculated');
    expect(restorationEvalRows(artifact, 'points').rows[0]?.decisionClock).toBeNull();

    const finalizedPull: ArchivedPull = {
      pullRunId: '10',
      coverage: 'archived',
      archiveKey: 'pull-10',
      universe: 'closing',
      observedAt: '2026-12-15T22:48:00.000Z',
      controllerEnqueuedAt: '2026-12-15T22:47:00.000Z',
      observationClock: 'RESPONSE_RECEIVED',
      rows: [{
        playerId: 17,
        playerName: 'Neto',
        teamId: 1,
        sportsbook: 'draftkings',
        propType: 'points',
        marketType: 'over_under',
        side: 'over',
        lineValue: '22.5',
        oddsAmerican: -110,
        oddsDecimal: '1.91',
        impliedProbability: '0.52',
        rawJsonPresent: true,
      }],
    };
    await finalizeHistoricalGame({
      game: { gameId: '940010', season: '2026', startTime: '2026-12-15T23:00:00.000Z', status: 'Final' },
      requiredPullIds: ['10'],
      pulls: [finalizedPull],
      observationStore: store,
      researchStore: store,
    });
    const finalized = await getPlayerPropsForExplorer({
      dateEt: '2026-12-15',
      gameId: '940010',
      limit: 25,
      offset: 0,
      marketType: 'over_under',
      restorationStore: store,
    });
    expect(finalized.sourceTable).toBe('s3.props_research');
    expect(finalized.rows[0]?.lineValue).toBe(22.5);
    expect(finalized.rows[0]?.snapshotAt).toBe('2026-12-15T22:48:00.000Z');
  });
});

describe('S3 pointer discovery', () => {
  function client(objects: Map<string, string>, listDenied = false) {
    return {
      async send(command: { input?: { Prefix?: string; MaxKeys?: number } }) {
        expect(command.input?.MaxKeys).toBe(POINTER_DISCOVERY_MAX_KEYS);
        if (listDenied) {
          throw Object.assign(new Error('AccessDenied'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } });
        }
        const prefix = command.input?.Prefix ?? '';
        const keys = [...objects.keys()].filter((key) => key.startsWith(prefix)).sort().slice(0, command.input?.MaxKeys ?? 1);
        return { Contents: keys.map((Key) => ({ Key })) };
      },
    };
  }

  function storeFor(objects: Map<string, string>, options?: { listDenied?: boolean; getDenied?: boolean }) {
    const listed = client(objects, options?.listDenied === true);
    return {
      async locate(key: string) {
        return discoverExactPointer(listed as never, 'nba-analytics-data-260029269390', key);
      },
      async get(key: string) {
        if (options?.getDenied || !objects.has(key)) {
          throw new PropsArchiveError('not_covered', 'production restoration read was denied and does not prove the object is absent');
        }
        return { body: Buffer.from(objects.get(key) ?? '', 'utf8'), etag: '"1"' };
      },
      async putIfAbsent() { return 'exists' as const; },
      async putPointer() { return 'conflict' as const; },
    };
  }

  it('treats a 403 get without a listed key as missing and keeps a denied list denied', async () => {
    const missing = storeFor(new Map());
    expect(await selectHistoricalPopulation(missing, '940020')).toBe('missing');
    const longer = new Map([[`${restorationPointerKey('940021')}.bak`, '{"gameId":"940021"}']]);
    expect(await selectHistoricalPopulation(storeFor(longer), '940021')).toBe('missing');
    expect(await selectHistoricalPopulation(storeFor(new Map(), { listDenied: true }), '940022')).toBe('denied');
    const present = new Map([[restorationPointerKey('940023'), '{"gameId":"940023"}']]);
    expect(await selectHistoricalPopulation(storeFor(present, { getDenied: true }), '940023')).toBe('denied');
    expect(await selectHistoricalPopulation(storeFor(present), '940023')).toBe('restoration');
    const research = new Map([[researchPointerKey('940024'), '{"gameId":"940024"}']]);
    expect(await selectHistoricalPopulation(storeFor(research), '940024')).toBe('finalized');
    const both = new Map([
      [restorationPointerKey('940025'), '{"gameId":"940025"}'],
      [researchPointerKey('940025'), '{"gameId":"940025"}'],
    ]);
    expect(await selectHistoricalPopulation(storeFor(both), '940025')).toBe('conflict');
    const corrupt = new Map([[restorationPointerKey('940026'), '{']]);
    expect(await selectHistoricalPopulation(storeFor(corrupt), '940026')).toBe('corrupt');
  });
});
