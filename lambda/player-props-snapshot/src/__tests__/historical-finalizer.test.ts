import { describe, expect, it } from 'vitest';
import { MemoryPropsObjectStore, PropsArchiveError } from '@/lib/historical/props-observation-archive';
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
});
