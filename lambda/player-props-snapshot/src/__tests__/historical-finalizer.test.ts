import { describe, expect, it } from 'vitest';
import { productionPropsObjectStore, MemoryPropsObjectStore, PropsArchiveError } from '@/lib/historical/props-observation-archive';
import { claimPublicationOwner } from '@/lib/historical/props-publication-owner';
import { researchPointerKey } from '@/lib/historical/props-research-archive';
import { publishRestoration, restorationPointerKey } from '@/lib/historical/props-source-archive';
import { buildRestorationArtifact, CLOSING_COLUMNS, FIRST_SEEN_COLUMNS, SNAPSHOT_COLUMNS, type RestorationCell } from '@/lib/historical/props-source-restoration';
import type { ArchivedPull } from '@/lib/historical/props-lifecycle';
import type { ResearchGame } from '@/lib/historical/props-research';
import { serveFinalizedHistorical } from '@/lib/historical/props-finalized-serving';
import {
  InMemoryArchiveStore,
  buildArchiveEnvelope,
  writeArchiveObject,
  PLAYER_PROP_SNAPSHOT_SOURCE,
  type PlayerPropArchiveRow,
} from '../player-prop-snapshot-archive';
import { executeHistoricalFinalizer, handler, runHistoricalFinalizer } from '../historical-finalizer';

const GAME: ResearchGame = { gameId: '930001', season: '2026', startTime: '2026-12-15T23:00:00.000Z', status: 'Final' };

const pull: ArchivedPull = {
  pullRunId: '10',
  coverage: 'archived',
  archiveKey: 'pull-10',
  observedAt: '2026-12-15T18:00:00.000Z',
  controllerEnqueuedAt: '2026-12-15T17:00:00.000Z',
  observationClock: 'RESPONSE_RECEIVED',
  rows: [{
    playerId: 7,
    playerName: 'A',
    teamId: 1,
    sportsbook: 'draftkings',
    propType: 'points',
    marketType: 'over_under',
    side: 'over',
    lineValue: '20.5',
    oddsAmerican: -110,
    oddsDecimal: '1.91',
    impliedProbability: '0.52',
    rawJsonPresent: true,
  }],
};

describe('historical finalizer entry', () => {
  it('stays disabled for a handler invocation and an unset dry run', async () => {
    await expect(handler()).resolves.toEqual({ status: 'disabled', processed: 0 });
    await expect(runHistoricalFinalizer({ env: {} })).resolves.toEqual({ status: 'disabled', processed: 0 });
  });

  it('finalizes one injected game and leaves incomplete coverage explicit', async () => {
    const complete = await runHistoricalFinalizer({
      env: { HISTORICAL_FINALIZER: 'dry_run' },
      game: GAME,
      requiredPullIds: ['10'],
      pulls: [pull],
      observationStore: new MemoryPropsObjectStore(),
      researchStore: new MemoryPropsObjectStore(),
    });
    expect(complete).toEqual({ status: 'complete', processed: 1 });
    const incomplete = await runHistoricalFinalizer({
      env: { HISTORICAL_FINALIZER: 'dry_run' },
      game: GAME,
      requiredPullIds: ['10', '11'],
      pulls: [pull],
      observationStore: new MemoryPropsObjectStore(),
      researchStore: new MemoryPropsObjectStore(),
    });
    expect(incomplete.status).toBe('incomplete');
  });

  it('finalizes one discovered game and serves it without the historical tables', async () => {
    const row: PlayerPropArchiveRow = {
      game_id: '940010',
      source_game_id: 940010,
      player_id: '17',
      source_player_id: 17,
      player_name: 'Neto',
      team_id: '1',
      opponent_id: '2',
      sportsbook: 'draftkings',
      prop_type: 'points',
      market_type: 'over_under',
      side: 'over',
      line_value: 20.5,
      odds_american: -110,
      odds_decimal: 1.91,
      implied_probability: 0.52,
      snapshot_at: '2026-12-15T18:00:00.000Z',
      game_start_time: '2026-12-15T23:00:00.000Z',
      source: PLAYER_PROP_SNAPSHOT_SOURCE,
      pull_run_id: 10,
      game_run_id: '10:940010',
      provider_updated_at: null,
      raw_json: { id: 1 },
    };
    const envelope = buildArchiveEnvelope({
      season: 2026,
      pullRunId: 10,
      gameId: '940010',
      sourceGameId: 940010,
      gameDate: '2026-12-15',
      snapshotAt: '2026-12-15T18:00:00.000Z',
      gameStartTime: '2026-12-15T23:00:00.000Z',
      rows: [row],
      observation: { observedAt: '2026-12-15T18:00:00.000Z', controllerEnqueuedAt: '2026-12-15T17:00:00.000Z' },
    });
    const archives = new InMemoryArchiveStore();
    const written = await writeArchiveObject({ store: archives, key: 'pull-10', envelope });
    expect(written.ok).toBe(true);
    const objects = new MemoryPropsObjectStore();
    const query = async (sql: string) => {
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
      if (sql.includes('pg_advisory_unlock')) return { rows: [] };
      if (sql.includes('FROM analytics.games')) {
        return { rows: [{ game_id: '940010', season: '2026', start_time: '2026-12-15T23:00:00.000Z', status: 'Final' }] };
      }
      return { rows: [{ pull_run_id: '10', status: 'success', archive_status: 'archived', archive_key: 'pull-10', completed_at: '2026-12-15T18:05:00.000Z' }] };
    };
    const finalized = await executeHistoricalFinalizer({
      query: { query },
      archiveStore: archives,
      observationStore: objects,
      researchStore: objects,
    });
    expect(finalized.results[0]?.status).toBe('complete');
    const served = await serveFinalizedHistorical({
      dateEt: '2026-12-15',
      gameId: '940010',
      limit: 25,
      offset: 0,
      store: objects,
    });
    expect(served.rows[0]).toMatchObject({ playerId: 17, lineValue: 20.5, sourceTable: 's3.props_research' });
    expect(served.unavailableGames).toBeUndefined();
  });

  it('does not finalize when pointer discovery is denied or the artifact is corrupt', async () => {
    const query = async (sql: string) => {
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
      if (sql.includes('pg_advisory_unlock')) return { rows: [] };
      if (sql.includes('FROM analytics.games')) {
        return { rows: [{ game_id: '940011', season: '2026', start_time: '2026-12-15T23:00:00.000Z', status: 'Final' }] };
      }
      return { rows: [] };
    };
    const denied = Object.assign(new MemoryPropsObjectStore(), {
      locate: async () => 'denied' as const,
    });
    const deniedRun = await executeHistoricalFinalizer({
      query: { query },
      archiveStore: new InMemoryArchiveStore(),
      observationStore: denied,
      researchStore: denied,
    });
    expect(deniedRun.results).toEqual([{ gameId: '940011', status: 'failed' }]);
    expect(denied.objects.size).toBe(0);

    const corrupt = Object.assign(new MemoryPropsObjectStore(), {
      locate: async () => 'present' as const,
      get: async () => { throw new PropsArchiveError('corrupt', 'research pointer is not json'); },
    });
    const corruptRun = await executeHistoricalFinalizer({
      query: { query },
      archiveStore: new InMemoryArchiveStore(),
      observationStore: corrupt,
      researchStore: corrupt,
    });
    expect(corruptRun.results).toEqual([{ gameId: '940011', status: 'failed' }]);
  });

  it('skips a restoration game, reuses research, and writes nothing when both pointers exist', async () => {
    const restored = new MemoryPropsObjectStore();
    await publishRestoration(restored, restorationArtifact('940201'), { coverageComplete: false });
    const before = restored.objects.size;
    const restoredRun = await executeHistoricalFinalizer({
      query: { query: queryFor('940201') },
      archiveStore: new InMemoryArchiveStore(),
      observationStore: restored,
      researchStore: restored,
    });
    expect(restoredRun.results).toEqual([{ gameId: '940201', status: 'already_preserved' }]);
    expect(restored.objects.has(researchPointerKey('940201'))).toBe(false);
    expect(restored.objects.size).toBe(before);

    const researched = new MemoryPropsObjectStore();
    const archives = await archivesFor('940202');
    const first = await executeHistoricalFinalizer({
      query: { query: queryFor('940202', true) },
      archiveStore: archives,
      observationStore: researched,
      researchStore: researched,
    });
    expect(first.results[0]?.status).toBe('complete');
    const keys = researched.objects.size;
    const second = await executeHistoricalFinalizer({
      query: { query: queryFor('940202', true) },
      archiveStore: archives,
      observationStore: researched,
      researchStore: researched,
    });
    expect(second.results).toEqual([{ gameId: '940202', status: 'already_finalized' }]);
    expect(researched.objects.size).toBe(keys);

    const both = new MemoryPropsObjectStore();
    await publishRestoration(both, restorationArtifact('940203'), { coverageComplete: false });
    both.objects.set(researchPointerKey('940203'), { body: Buffer.from(`${JSON.stringify({ gameId: '940203' })}\n`), etag: '"r"' });
    const bothBefore = both.objects.size;
    const conflict = await executeHistoricalFinalizer({
      query: { query: queryFor('940203') },
      archiveStore: new InMemoryArchiveStore(),
      observationStore: both,
      researchStore: both,
    });
    expect(conflict.results).toEqual([{ gameId: '940203', status: 'conflict' }]);
    expect(both.objects.size).toBe(bothBefore);
  });

  it('fails closed for a denied restoration pointer and a corrupt restoration artifact', async () => {
    const denied = Object.assign(new MemoryPropsObjectStore(), {
      locate: async (key: string) => key.includes('source-restoration') ? 'denied' as const : 'missing' as const,
    });
    const deniedRun = await executeHistoricalFinalizer({
      query: { query: queryFor('940204') },
      archiveStore: new InMemoryArchiveStore(),
      observationStore: denied,
      researchStore: denied,
    });
    expect(deniedRun.results).toEqual([{ gameId: '940204', status: 'failed' }]);
    expect(denied.objects.size).toBe(0);

    const corrupt = new MemoryPropsObjectStore();
    await publishRestoration(corrupt, restorationArtifact('940205'), { coverageComplete: false });
    const pointer = JSON.parse(corrupt.objects.get(restorationPointerKey('940205'))!.body.toString('utf8')) as { objectKey: string };
    corrupt.objects.set(pointer.objectKey, { body: Buffer.from('not-the-artifact'), etag: '"bad"' });
    const keys = new Set(corrupt.objects.keys());
    const corruptRun = await executeHistoricalFinalizer({
      query: { query: queryFor('940205') },
      archiveStore: new InMemoryArchiveStore(),
      observationStore: corrupt,
      researchStore: corrupt,
    });
    expect(corruptRun.results).toEqual([{ gameId: '940205', status: 'failed' }]);
    expect(new Set(corrupt.objects.keys())).toEqual(keys);
  });

  it('lets one publisher own the game and keeps a second finalizer from writing', async () => {
    const store = new MemoryPropsObjectStore();
    const claims = await Promise.all([
      claimPublicationOwner(store, '940206', 'research'),
      claimPublicationOwner(store, '940206', 'restoration'),
    ]);
    expect(claims.filter((claim) => claim === 'claimed')).toHaveLength(1);
    expect(claims.filter((claim) => claim === 'blocked')).toHaveLength(1);
    await expect(publishRestoration(store, restorationArtifact('940206'), { coverageComplete: false })).rejects.toMatchObject({ code: 'conflict' });
    expect(store.objects.has(restorationPointerKey('940206'))).toBe(false);
    const owned = store.objects.size;
    const retry = await executeHistoricalFinalizer({
      query: { query: queryFor('940206') },
      archiveStore: new InMemoryArchiveStore(),
      observationStore: store,
      researchStore: store,
    });
    expect(['already_preserved', 'incomplete', 'failed']).toContain(retry.results[0]?.status);
    expect(store.objects.size).toBe(owned);
  });

  it('discovers both pointers on the production store and refuses a restoration write', async () => {
    const sent: string[] = [];
    const client = { send: async () => { sent.push('list'); return { Contents: [] }; } };
    const store = productionPropsObjectStore(client as never, 'nba-analytics-data-260029269390');
    await expect(store.locate?.(restorationPointerKey('940207'))).resolves.toBe('missing');
    await expect(store.locate?.(researchPointerKey('940207'))).resolves.toBe('missing');
    await expect(store.putPointer(restorationPointerKey('940207'), Buffer.from('{}\n'), { ifNoneMatch: '*' })).rejects.toMatchObject({ code: 'not_covered' });
    expect(sent).toEqual(['list', 'list']);
  });
});

function restorationArtifact(gameId: string) {
  const cell = (columns: readonly string[], values: Record<string, string | null>): RestorationCell[] => columns.map((column) => values[column] ?? null);
  return buildRestorationArtifact({
    gameId,
    snapshots: [cell(SNAPSHOT_COLUMNS, { id: '1', game_id: gameId, player_id: '17', player_name: 'Neto', sportsbook: 'draftkings', prop_type: 'points', market_type: 'over_under', side: 'over', line_value: '20.5', odds_american: '-110', fetched_at: '2026-10-21 21:58:59.703+00' })],
    closing: [cell(CLOSING_COLUMNS, { id: '1', game_id: gameId, player_id: '17', sportsbook: 'draftkings', prop_type: 'points', market_type: 'over_under', side: 'over', line_value: '20.5', odds_american: '-110', fetched_at: '2026-10-21 21:58:59.703+00' })],
    firstSeen: [cell(FIRST_SEEN_COLUMNS, { id: '1', game_id: gameId, player_id: '17', sportsbook: 'draftkings', prop_type: 'points', market_type: 'over_under', side: 'over', line_value: '20.5', odds_american: '-110', fetched_at: '2026-10-21 21:58:59.703+00' })],
  });
}

function queryFor(gameId: string, withRun = false) {
  return async (sql: string) => {
    if (/insert|update|delete/i.test(sql)) throw new Error(`historical finalizer issued a write: ${sql}`);
    if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
    if (sql.includes('pg_advisory_unlock')) return { rows: [] };
    if (sql.includes('FROM analytics.games')) {
      return { rows: [{ game_id: gameId, season: '2026', start_time: '2026-12-15T23:00:00.000Z', status: 'Final' }] };
    }
    if (!withRun) return { rows: [] };
    return { rows: [{ pull_run_id: '10', status: 'success', archive_status: 'archived', archive_key: `pull-${gameId}`, completed_at: '2026-12-15T18:05:00.000Z' }] };
  };
}

async function archivesFor(gameId: string): Promise<InMemoryArchiveStore> {
  const row: PlayerPropArchiveRow = {
    game_id: gameId,
    source_game_id: Number(gameId),
    player_id: '17',
    source_player_id: 17,
    player_name: 'Neto',
    team_id: '1',
    opponent_id: '2',
    sportsbook: 'draftkings',
    prop_type: 'points',
    market_type: 'over_under',
    side: 'over',
    line_value: 20.5,
    odds_american: -110,
    odds_decimal: 1.91,
    implied_probability: 0.52,
    snapshot_at: '2026-12-15T18:00:00.000Z',
    game_start_time: '2026-12-15T23:00:00.000Z',
    source: PLAYER_PROP_SNAPSHOT_SOURCE,
    pull_run_id: 10,
    game_run_id: `10:${gameId}`,
    provider_updated_at: null,
    raw_json: { id: 1 },
  };
  const envelope = buildArchiveEnvelope({
    season: 2026,
    pullRunId: 10,
    gameId,
    sourceGameId: Number(gameId),
    gameDate: '2026-12-15',
    snapshotAt: '2026-12-15T18:00:00.000Z',
    gameStartTime: '2026-12-15T23:00:00.000Z',
    rows: [row],
    observation: { observedAt: '2026-12-15T18:00:00.000Z', controllerEnqueuedAt: '2026-12-15T17:00:00.000Z' },
  });
  const archives = new InMemoryArchiveStore();
  const written = await writeArchiveObject({ store: archives, key: `pull-${gameId}`, envelope });
  if (!written.ok) throw new Error('test archive was not stored');
  return archives;
}
