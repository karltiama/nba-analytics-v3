import { afterEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.SUPABASE_DB_URL ??= 'postgres://invalid:invalid@127.0.0.1:1/none';
});
import { getPlayerPropsForExplorer } from '@/lib/betting/props-explorer-serving';
import { selectHistoricalPopulation } from '@/lib/historical/props-historical-selection';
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
      observedAt: '2026-12-15T18:00:00.000Z',
      controllerEnqueuedAt: '2026-12-15T17:00:00.000Z',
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
    expect(finalized.rows[0]?.snapshotAt).toBe('2026-12-15T18:00:00.000Z');
  });
});
