import { afterEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.SUPABASE_DB_URL ??= 'postgres://invalid:invalid@127.0.0.1:1/none';
});
import { MemoryPropsObjectStore, PropsArchiveError, type PropsObjectStore } from '@/lib/historical/props-observation-archive';
import { publishRestoration } from '@/lib/historical/props-source-archive';
import {
  CLOSING_COLUMNS,
  FIRST_SEEN_COLUMNS,
  SNAPSHOT_COLUMNS,
  buildRestorationArtifact,
  type RestorationCell,
} from '@/lib/historical/props-source-restoration';
import { reconciliationChecksumSql, reconciliationSessionSql } from '@/lib/historical/props-reconciliation';
import { historicalPropsSource } from '@/lib/props/s3-closing/source';
import {
  assertIsolatedRestorationEnv,
  clearRestorationCache,
  loadRestorationGame,
  preservedClosingVerdict,
  restorationEvalRows,
  restorationQuickBuilds,
  serveHistoricalRestoration,
  snapshotIdentities,
} from '@/lib/historical/props-restoration-product';
import { getPlayerPropsForExplorer } from '@/lib/betting/props-explorer-serving';

function row(columns: readonly string[], values: Record<string, string | null>): RestorationCell[] {
  return columns.map((column) => values[column] ?? null);
}

const snapshot = row(SNAPSHOT_COLUMNS, {
  id: '6f1e8c2a-9b34-4d5e-8f70-123456789abc',
  game_id: '940001',
  player_id: '17',
  player_name: 'José "Neto" \\ O\'Brien',
  sportsbook: 'draftkings',
  prop_type: 'points',
  market_type: 'over_under',
  side: 'over',
  line_value: '20.5',
  odds_american: '-110',
  odds_decimal: '1.9090909090909092',
  implied_probability: '0.5238095238095238',
  fetched_at: '2026-10-21 21:58:59.703+00',
});

const closing = row(CLOSING_COLUMNS, {
  game_id: '940001',
  player_id: '17',
  player_name: 'José "Neto"',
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

describe('restoration product reads', () => {
  afterEach(() => {
    clearRestorationCache();
    delete process.env.HISTORICAL_PROPS_SOURCE;
  });

  it('keeps postgres as the default and refuses a production restoration target', () => {
    expect(historicalPropsSource({})).toBe('postgres');
    expect(historicalPropsSource({ HISTORICAL_PROPS_SOURCE: 's3' })).toBe('postgres');
    expect(() => assertIsolatedRestorationEnv({
      HISTORICAL_RESTORATION_ENDPOINT: 'https://s3.amazonaws.com',
      HISTORICAL_RESTORATION_BUCKET: 'nba-analytics-data-260029269390',
    })).toThrow(/isolated loopback/);
  });

  it('serves preserved rows from the restoration object without inventing an observation id', async () => {
    const store = new MemoryPropsObjectStore();
    const artifact = buildRestorationArtifact({ gameId: '940001', snapshots: [snapshot], closing: [closing], firstSeen: [firstSeen] });
    await publishRestoration(store, artifact, { coverageComplete: false });
    const served = await serveHistoricalRestoration({
      dateEt: '2026-10-21',
      gameId: '940001',
      limit: 25,
      offset: 0,
      marketType: 'over_under',
      restorationStore: store,
    });
    expect(served.sourceTable).toBe('s3.props_source_restoration');
    expect(served.rows[0]?.playerName).toBe('José "Neto"');
    expect(served.rows[0]?.lineValue).toBe(20.5);
    expect(served.rows[0]?.movementAvailability).toBe('calculated');
    expect(served.historicalProvenance?.sampleComplete).toBe(false);
    expect(served.historicalProvenance?.ambiguousDecisionClocks).toBe(1);
    expect(served.historicalProvenance?.reconciledAgainstCurrentProduction).toBe(false);
    expect(snapshotIdentities(artifact)[0]?.id).toBe('6f1e8c2a-9b34-4d5e-8f70-123456789abc');
    expect(preservedClosingVerdict(artifact, { playerId: '17', propType: 'points', side: 'over', lineValue: '20.5' })).toBe('ambiguous');
    const evaluated = restorationEvalRows(artifact, 'points');
    expect(evaluated.sampleComplete).toBe(false);
    expect(evaluated.rows[0]?.statActual).toBeNull();
    expect(evaluated.rows[0]?.betWon).toBeNull();
    const again = await loadRestorationGame(store, '940001');
    expect(again?.objectRequests).toBe(0);
    const builds = restorationQuickBuilds({ sportsbook: 'draftkings', preset: 'balanced', gameIds: ['940001'], loadedGames: 1, observationIds: 1 });
    expect(builds.status).toBe('empty');
    expect(builds.limitations.join(' ')).toMatch(/not a complete pregame research sample/);
  });

  it('keeps a research-only closing when movement history is unavailable', async () => {
    const withGame = (cells: RestorationCell[], columns: readonly string[], gameId: string): RestorationCell[] => {
      const copy = [...cells];
      copy[columns.indexOf('game_id')] = gameId;
      return copy;
    };
    const store = new MemoryPropsObjectStore();
    const researchOnly = buildRestorationArtifact({
      gameId: '940002',
      snapshots: [],
      closing: [withGame(closing, CLOSING_COLUMNS, '940002')],
      firstSeen: [],
    });
    await publishRestoration(store, researchOnly, { coverageComplete: false });
    const served = await serveHistoricalRestoration({ dateEt: '2026-10-21', gameId: '940002', limit: 25, offset: 0, restorationStore: store });
    expect(served.rows).toHaveLength(1);
    expect(served.rows[0]?.movement).toBeNull();
    expect(served.rows[0]?.movementAvailability).toBe('unavailable');

    const otherPlayer = [...snapshot];
    otherPlayer[SNAPSHOT_COLUMNS.indexOf('player_id')] = '99';
    otherPlayer[SNAPSHOT_COLUMNS.indexOf('game_id')] = '940003';
    const emptyHistory = buildRestorationArtifact({
      gameId: '940003',
      snapshots: [otherPlayer],
      closing: [withGame(closing, CLOSING_COLUMNS, '940003')],
      firstSeen: [],
    });
    await publishRestoration(store, emptyHistory, { coverageComplete: false });
    const empty = await serveHistoricalRestoration({ dateEt: '2026-10-21', gameId: '940003', limit: 25, offset: 0, restorationStore: store });
    expect(empty.rows).toHaveLength(1);
    expect(empty.rows[0]?.movementAvailability).toBe('empty');

    // Restored rows without a name get one from the roster, and name search finds them.
    const unnamed = withGame(closing, CLOSING_COLUMNS, '940004');
    unnamed[CLOSING_COLUMNS.indexOf('player_name')] = null;
    await publishRestoration(store, buildRestorationArtifact({ gameId: '940004', snapshots: [], closing: [unnamed], firstSeen: [] }), { coverageComplete: false });
    const named = await serveHistoricalRestoration({
      dateEt: '2026-10-21', gameId: '940004', limit: 25, offset: 0, restorationStore: store, playerName: 'brunson',
      playerNames: async (ids) => new Map(ids.map((id) => [id, 'Jalen Brunson'])),
    });
    expect(named.totalMatching).toBe(1);
    expect(named.rows[0]?.playerName).toBe('Jalen Brunson');

    // One selected book is compared with every book on the same line.
    const fd = withGame(closing, CLOSING_COLUMNS, '940005');
    fd[CLOSING_COLUMNS.indexOf('sportsbook')] = 'fanduel';
    fd[CLOSING_COLUMNS.indexOf('odds_american')] = '120';
    const dk = withGame(closing, CLOSING_COLUMNS, '940005');
    await publishRestoration(store, buildRestorationArtifact({ gameId: '940005', snapshots: [], closing: [dk, fd], firstSeen: [] }), { coverageComplete: false });
    const single = await serveHistoricalRestoration({ dateEt: '2026-10-21', gameId: '940005', limit: 25, offset: 0, restorationStore: store, sportsbook: 'draftkings' });
    expect(single.totalMatching).toBe(1);
    expect(single.rows[0]?.bestPrice).toMatchObject({ sportsbook: 'fanduel', bookCount: 2, isBest: false, marketWide: true });
  });

  it('keeps the closing archive when provenance retrieval is denied', async () => {
    const inner = new MemoryPropsObjectStore();
    const artifact = buildRestorationArtifact({ gameId: '940001', snapshots: [snapshot], closing: [closing], firstSeen: [firstSeen] });
    await publishRestoration(inner, artifact, { coverageComplete: false });
    const store: PropsObjectStore = {
      get: async (key, maxBytes) => {
        if (key.endsWith('/provenance.json')) throw new PropsArchiveError('not_covered', 'denied');
        return inner.get(key, maxBytes);
      },
      putIfAbsent: (key, body, contentType) => inner.putIfAbsent(key, body, contentType),
      putPointer: (key, body, match) => inner.putPointer(key, body, match),
    };
    const loaded = await loadRestorationGame(store, '940001');
    expect(loaded?.provenanceState).toBe('unavailable');
    expect(loaded?.artifact.closing.rowCount).toBe(1);
  });

  it('does not read PostgreSQL when the explorer is in restoration mode', async () => {
    process.env.HISTORICAL_PROPS_SOURCE = 'restoration';
    const store = new MemoryPropsObjectStore();
    const artifact = buildRestorationArtifact({ gameId: '940001', snapshots: [snapshot], closing: [closing], firstSeen: [firstSeen] });
    await publishRestoration(store, artifact, { coverageComplete: false });
    const served = await getPlayerPropsForExplorer({
      dateEt: '2026-10-21',
      gameId: '940001',
      limit: 10,
      offset: 0,
      restorationStore: store,
    });
    expect(served.rows).toHaveLength(1);
    expect(served.sourceTable).toBe('s3.props_source_restoration');
  });

  it('states the checksum contract', () => {
    expect(reconciliationSessionSql().join('\n')).toMatch(/TIME ZONE 'UTC'/);
    expect(reconciliationChecksumSql('snapshots')).toContain('sha256');
    expect(reconciliationChecksumSql('snapshots')).toContain('id::text');
    expect(reconciliationChecksumSql('closing')).toContain('player_id, sportsbook, prop_type, side');
    expect(reconciliationChecksumSql('firstSeen')).toContain("E'\\n'");
  });
});
