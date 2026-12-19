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
import {
  assertProductionFinalizerEnv,
  executeHistoricalFinalizer,
  FINALIZER_PUBLICATION_CAP,
  finalizerConnectionSupportsSessionLocks,
  finalizerGameProblem,
  handler,
  parseFinalizerEvent,
  runHistoricalFinalizer,
} from '../historical-finalizer';

const GAME: ResearchGame = { gameId: '930001', season: '2026', startTime: '2026-12-15T23:00:00.000Z', status: 'Final' };

const pull: ArchivedPull = {
  pullRunId: '10',
  coverage: 'archived',
  archiveKey: 'pull-10',
  observedAt: '2026-12-15T22:48:00.000Z',
  controllerEnqueuedAt: '2026-12-15T22:47:00.000Z',
  observationClock: 'RESPONSE_RECEIVED',
  universe: 'closing',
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
  it('accepts only the finalizer read role, including the pooler suffix', () => {
    const env = {
      HISTORICAL_FINALIZER: 'enabled',
      HISTORICAL_FINALIZER_TARGET: 'production',
      HISTORICAL_FINALIZER_EXECUTE: 'authorized',
      HISTORICAL_FINALIZER_BUCKET: 'nba-analytics-data-260029269390',
    };
    expect(assertProductionFinalizerEnv({
      ...env,
      SUPABASE_DB_URL: 'postgresql://court_context_finalizer_read@127.0.0.1:5432/postgres',
    }).connectionString).toContain('court_context_finalizer_read');
    expect(assertProductionFinalizerEnv({
      ...env,
      SUPABASE_DB_URL: 'postgresql://court_context_finalizer_read.projectref@127.0.0.1:5432/postgres',
    }).bucket).toBe('nba-analytics-data-260029269390');
    expect(() => assertProductionFinalizerEnv({
      ...env,
      SUPABASE_DB_URL: 'postgresql://court_context_ingestion.projectref@127.0.0.1:5432/postgres',
    })).toThrow(/read role/);
    expect(finalizerConnectionSupportsSessionLocks('postgresql://court_context_finalizer_read@127.0.0.1:5432/postgres')).toBe(true);
    expect(finalizerConnectionSupportsSessionLocks('postgresql://court_context_finalizer_read.projectref@host:6543/postgres')).toBe(false);
    expect(() => assertProductionFinalizerEnv({
      ...env,
      SUPABASE_DB_URL: 'postgresql://court_context_finalizer_read.projectref@host:6543/postgres',
    })).toThrow(/session-mode/);
    expect(parseFinalizerEvent({ connectivityProbe: true })).toEqual({ connectivityProbe: true });
    expect(parseFinalizerEvent({ connectivityProbe: true, gameId: '21718234' })).toMatchObject({ error: expect.stringMatching(/connectivity probe/) });
  });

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
      snapshot_at: '2026-12-15T22:48:00.000Z',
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
      snapshotAt: '2026-12-15T22:48:00.000Z',
      gameStartTime: '2026-12-15T23:00:00.000Z',
      rows: [row],
      observation: { observedAt: '2026-12-15T22:48:00.000Z', controllerEnqueuedAt: '2026-12-15T22:47:00.000Z' },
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
      return { rows: [{ pull_run_id: '10', status: 'success', archive_status: 'archived', archive_key: 'pull-10', completed_at: '2026-12-15T22:50:00.000Z', universe: 'closing' }] };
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
    expect(deniedRun.results).toEqual([{ gameId: '940011', status: 'failed', reason: 'denied' }]);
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
    expect(corruptRun.results).toEqual([{ gameId: '940011', status: 'failed', reason: 'corrupt' }]);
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
    expect(restoredRun.results).toEqual([{ gameId: '940201', status: 'already_preserved', reason: 'restoration_owned' }]);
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
    expect(second.results).toEqual([{ gameId: '940202', status: 'already_finalized', reason: 'already_finalized' }]);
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
    expect(conflict.results).toEqual([{ gameId: '940203', status: 'conflict', reason: 'publication_ownership' }]);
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
    expect(deniedRun.results).toEqual([{ gameId: '940204', status: 'failed', reason: 'denied' }]);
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
    expect(corruptRun.results).toEqual([{ gameId: '940205', status: 'failed', reason: 'corrupt' }]);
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

  it('treats AccessDenied on a missing writable published.json as absence', async () => {
    const denied = Object.assign(new Error('AccessDenied'), {
      name: 'AccessDenied',
      $metadata: { httpStatusCode: 403 },
    });
    const client = {
      send: async (cmd: { constructor?: { name?: string }; input?: { Key?: string } }) => {
        const name = cmd?.constructor?.name ?? '';
        const key = cmd?.input?.Key ?? '';
        if (name.includes('GetObject') || key.includes('published.json') || key.includes('/objects/')) {
          throw denied;
        }
        throw denied;
      },
    };
    const store = productionPropsObjectStore(client as never, 'nba-analytics-data-260029269390');
    await expect(
      store.get('historical-props/schema=props-observations.v1/game=21718234/published.json', 4096)
    ).resolves.toBeNull();
    await expect(
      store.get('historical-props/schema=props-research.v2/game=21718234/published.json', 4096)
    ).resolves.toBeNull();
    await expect(
      store.get(
        'historical-props/schema=props-observations.v1/game=21718234/objects/2440ff3911507e729b6c4efe5071548c41a12915791cfbd6f2a2039fa5d13e7e.json.gz',
        4096
      )
    ).rejects.toMatchObject({ code: 'not_covered' });
    await expect(
      store.get('historical-props/schema=props-source-restoration.v1/game=21718234/published.json', 4096)
    ).rejects.toMatchObject({ code: 'not_covered' });
  });

  it('passes an older pending game and finalizes the newer game', async () => {
    const newer = await archivesFor('940302');
    const seen: string[] = [];
    const query = async (sql: string, params?: readonly unknown[]) => {
      seen.push(sql);
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
      if (sql.includes('pg_advisory_unlock')) return { rows: [] };
      if (sql.includes('FROM analytics.games')) {
        expect(sql).toContain('start_time DESC');
        return { rows: [
          { game_id: '940301', season: '2026', start_time: '2026-12-16T00:00:00.000Z', status: 'Final' },
          { game_id: '940302', season: '2026', start_time: '2026-12-15T23:00:00.000Z', status: 'Final' },
        ] };
      }
      if (String(params?.[0]) === '940301') {
        return { rows: [{ pull_run_id: '1', status: 'started', archive_status: 'pending', archive_key: null, completed_at: null, universe: null }] };
      }
      return { rows: [{ pull_run_id: '10', status: 'success', archive_status: 'archived', archive_key: 'pull-940302', completed_at: '2026-12-15T22:50:00.000Z', universe: 'closing' }] };
    };
    const objects = new MemoryPropsObjectStore();
    const run = await executeHistoricalFinalizer({
      query: { query },
      archiveStore: newer,
      observationStore: objects,
      researchStore: objects,
      maxGames: 5,
      now: new Date('2026-12-16T12:00:00.000Z'),
    });
    expect(run.results.map((row) => [row.gameId, row.status, row.reason])).toEqual([
      ['940301', 'pending', 'pending'],
      ['940302', 'complete', 'published'],
    ]);
    expect(run.processed).toBe(1);
    expect(run.budgets.archiveReads).toBe(1);
    expect(seen.some((sql) => sql.includes('LIMIT $1') && !sql.includes('start_time DESC'))).toBe(false);
  });

  it('caps scheduled publications at one while still progressing past ineligible games', async () => {
    const first = await archivesFor('940501', '2026-12-16T00:30:00.000Z');
    const second = await archivesFor('940502', '2026-12-16T00:00:00.000Z');
    const archives = new InMemoryArchiveStore();
    for (const [key, value] of first.objects) archives.objects.set(key, value);
    for (const [key, value] of second.objects) archives.objects.set(key, value);
    const objects = new MemoryPropsObjectStore();
    const run = await executeHistoricalFinalizer({
      query: {
        query: async (sql, params) => {
          if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
          if (sql.includes('pg_advisory_unlock')) return { rows: [] };
          if (sql.includes('FROM analytics.games')) {
            return { rows: [
              { game_id: '940500', season: '2026', start_time: '2026-12-16T01:00:00.000Z', status: 'Final' },
              { game_id: '940501', season: '2026', start_time: '2026-12-16T00:30:00.000Z', status: 'Final' },
              { game_id: '940502', season: '2026', start_time: '2026-12-16T00:00:00.000Z', status: 'Final' },
            ] };
          }
          if (String(params?.[0]) === '940500') {
            return { rows: [{ pull_run_id: '1', status: 'started', archive_status: 'pending', archive_key: null, completed_at: null, universe: null }] };
          }
          const gameId = String(params?.[0]);
          const tip = gameId === '940501' ? '2026-12-16T00:20:00.000Z' : '2026-12-15T23:50:00.000Z';
          return { rows: [{ pull_run_id: '10', status: 'success', archive_status: 'archived', archive_key: `pull-${gameId}`, completed_at: tip, universe: 'closing' }] };
        },
      },
      archiveStore: archives,
      observationStore: objects,
      researchStore: objects,
      maxGames: 1,
      now: new Date('2026-12-16T12:00:00.000Z'),
    });
    expect(run.processed).toBe(1);
    expect(run.results.map((row) => [row.gameId, row.status, row.reason])).toEqual([
      ['940500', 'pending', 'pending'],
      ['940501', 'complete', 'published'],
      ['940502', 'publication_cap', 'publication_cap'],
    ]);
  });

  it('records an oversized game as failed and still publishes the rest of the slate', async () => {
    const big = await archivesFor('940601', '2026-12-16T00:30:00.000Z');
    const ok = await archivesFor('940602', '2026-12-16T00:00:00.000Z');
    const archives = new InMemoryArchiveStore();
    for (const [key, value] of big.objects) archives.objects.set(key, value);
    for (const [key, value] of ok.objects) archives.objects.set(key, value);
    const objects = new MemoryPropsObjectStore();
    const observationStore = {
      putIfAbsent: async (key: string, body: Buffer, type: string) => {
        if (key.includes('props-observations.v1/game=940601/')) {
          throw new PropsArchiveError('too_large', 'logical archive exceeds the output cap');
        }
        return objects.putIfAbsent(key, body, type);
      },
      putPointer: objects.putPointer.bind(objects),
      get: objects.get.bind(objects),
    };
    const run = await executeHistoricalFinalizer({
      query: {
        query: async (sql, params) => {
          if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
          if (sql.includes('pg_advisory_unlock')) return { rows: [] };
          if (sql.includes('FROM analytics.games')) {
            return { rows: [
              { game_id: '940601', season: '2026', start_time: '2026-12-16T00:30:00.000Z', status: 'Final' },
              { game_id: '940602', season: '2026', start_time: '2026-12-16T00:00:00.000Z', status: 'Final' },
            ] };
          }
          const gameId = String(params?.[0]);
          const tip = gameId === '940601' ? '2026-12-16T00:20:00.000Z' : '2026-12-15T23:50:00.000Z';
          return { rows: [{ pull_run_id: '10', status: 'success', archive_status: 'archived', archive_key: `pull-${gameId}`, completed_at: tip, universe: 'closing' }] };
        },
      },
      archiveStore: archives,
      observationStore,
      researchStore: objects,
      maxGames: FINALIZER_PUBLICATION_CAP,
      now: new Date('2026-12-16T12:00:00.000Z'),
    });
    expect(run.results.map((row) => [row.gameId, row.status, row.reason])).toEqual([
      ['940601', 'failed', 'too_large'],
      ['940602', 'complete', 'published'],
    ]);
    expect(run.processed).toBe(1);
  });

  it('classifies per-game content errors and leaves infrastructure errors to throw', () => {
    expect(FINALIZER_PUBLICATION_CAP).toBe(15);
    expect(finalizerGameProblem(new Error('observation count exceeds the archive cap'))).toBe('too_large');
    expect(finalizerGameProblem(new PropsArchiveError('too_large', 'research artifact exceeds the object cap'))).toBe('too_large');
    expect(finalizerGameProblem(new PropsArchiveError('corrupt', 'x'))).toBe('archive_corrupt');
    expect(finalizerGameProblem(new Error('observation id is duplicated'))).toBe('invalid_observation');
    expect(finalizerGameProblem(new PropsArchiveError('not_covered', 'read was denied'))).toBeNull();
    expect(finalizerGameProblem(new PropsArchiveError('missing', 'x'))).toBeNull();
    expect(finalizerGameProblem(new Error('socket hang up'))).toBeNull();
  });

  it('refuses a second concurrent finalizer when the advisory lock is held', async () => {
    const run = await executeHistoricalFinalizer({
      query: {
        query: async (sql) => {
          if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: false }] };
          if (sql.includes('pg_advisory_unlock')) return { rows: [] };
          throw new Error(`unexpected query: ${sql}`);
        },
      },
      archiveStore: new InMemoryArchiveStore(),
      observationStore: new MemoryPropsObjectStore(),
      researchStore: new MemoryPropsObjectStore(),
      maxGames: 1,
    });
    expect(run).toEqual({
      status: 'completed',
      processed: 0,
      results: [{ gameId: '*', status: 'retry_owned', reason: 'advisory_lock' }],
      budgets: { candidates: 0, queries: 2, archiveReads: 0, publications: 0 },
    });
  });

  it('finalizes only the requested game id and still requires a canonical close', async () => {
    const objects = new MemoryPropsObjectStore();
    const missing = await executeHistoricalFinalizer({
      query: { query: queryFor('940303') },
      archiveStore: new InMemoryArchiveStore(),
      observationStore: objects,
      researchStore: objects,
      gameId: '940303',
      maxGames: 5,
    });
    expect(missing.results).toEqual([{ gameId: '940303', status: 'incomplete', reason: 'incomplete' }]);
    expect(objects.objects.size).toBe(0);

    const archives = await archivesFor('940304');
    const published = await executeHistoricalFinalizer({
      query: { query: async (sql, params) => {
        if (sql.includes('g.game_id = $1')) {
          expect(params).toEqual(['940304']);
          return { rows: [{ game_id: '940304', season: '2026', start_time: '2026-12-15T23:00:00.000Z', status: 'Final' }] };
        }
        return queryFor('940304', true)(sql);
      } },
      archiveStore: archives,
      observationStore: objects,
      researchStore: objects,
      gameId: '940304',
      maxGames: 5,
    });
    expect(published.results[0]).toMatchObject({ gameId: '940304', status: 'complete', reason: 'published' });
    const served = await serveFinalizedHistorical({
      dateEt: '2026-12-15',
      gameId: '940304',
      limit: 25,
      offset: 0,
      store: objects,
    });
    expect(served.rows[0]?.sourceTable).toBe('s3.props_research');
  });

  it('does not publish when the closing archive is outside the window or the clock is invalid', async () => {
    const outside = await archivesFor('940305');
    const outsideObjects = new MemoryPropsObjectStore();
    const outsideRun = await executeHistoricalFinalizer({
      query: { query: queryFor('940305', true) },
      archiveStore: outside,
      observationStore: outsideObjects,
      researchStore: outsideObjects,
      maxGames: 5,
      now: new Date('2026-12-16T12:00:00.000Z'),
    });
    expect(outsideRun.results[0]?.status).toBe('complete');

    const early = new InMemoryArchiveStore();
    const earlyEnvelope = buildArchiveEnvelope({
      season: 2026,
      pullRunId: 10,
      gameId: '940306',
      sourceGameId: 940306,
      gameDate: '2026-12-15',
      snapshotAt: '2026-12-15T18:00:00.000Z',
      gameStartTime: '2026-12-15T23:00:00.000Z',
      rows: [{
        game_id: '940306', source_game_id: 940306, player_id: '17', source_player_id: 17, player_name: 'Neto',
        team_id: '1', opponent_id: '2', sportsbook: 'draftkings', prop_type: 'points', market_type: 'over_under',
        side: 'over', line_value: 20.5, odds_american: -110, odds_decimal: 1.91, implied_probability: 0.52,
        snapshot_at: '2026-12-15T18:00:00.000Z', game_start_time: '2026-12-15T23:00:00.000Z',
        source: PLAYER_PROP_SNAPSHOT_SOURCE, pull_run_id: 10, game_run_id: '10:940306', provider_updated_at: null, raw_json: { id: 1 },
      }],
      observation: { observedAt: '2026-12-15T18:00:00.000Z', controllerEnqueuedAt: '2026-12-15T17:00:00.000Z' },
    });
    expect((await writeArchiveObject({ store: early, key: 'pull-940306', envelope: earlyEnvelope })).ok).toBe(true);
    const earlyObjects = new MemoryPropsObjectStore();
    const earlyRun = await executeHistoricalFinalizer({
      query: { query: queryFor('940306', true) },
      archiveStore: early,
      observationStore: earlyObjects,
      researchStore: earlyObjects,
      maxGames: 5,
      now: new Date('2026-12-16T12:00:00.000Z'),
    });
    expect(earlyRun.results[0]).toMatchObject({ status: 'outside_window', reason: 'outside_window' });
    expect(earlyObjects.objects.size).toBe(0);

    const broken = new InMemoryArchiveStore();
    broken.objects.set('pull-940307', { body: Buffer.from('not-an-archive'), metadata: {} });
    const brokenObjects = new MemoryPropsObjectStore();
    const brokenRun = await executeHistoricalFinalizer({
      query: { query: queryFor('940307', true) },
      archiveStore: broken,
      observationStore: brokenObjects,
      researchStore: brokenObjects,
      maxGames: 5,
      now: new Date('2026-12-16T12:00:00.000Z'),
    });
    expect(['invalid_clock', 'incomplete', 'failed']).toContain(brokenRun.results[0]?.status);
    expect(brokenObjects.objects.size).toBe(0);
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
    return { rows: [{ pull_run_id: '10', status: 'success', archive_status: 'archived', archive_key: `pull-${gameId}`, completed_at: '2026-12-15T22:50:00.000Z', universe: 'closing' }] };
  };
}

async function archivesFor(gameId: string, gameStartTime = '2026-12-15T23:00:00.000Z'): Promise<InMemoryArchiveStore> {
  const observedAt = new Date(new Date(gameStartTime).getTime() - 12 * 60 * 1000).toISOString();
  const enqueuedAt = new Date(new Date(gameStartTime).getTime() - 13 * 60 * 1000).toISOString();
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
    snapshot_at: observedAt,
    game_start_time: gameStartTime,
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
    gameDate: gameStartTime.slice(0, 10),
    snapshotAt: observedAt,
    gameStartTime,
    rows: [row],
    observation: { observedAt, controllerEnqueuedAt: enqueuedAt },
  });
  const archives = new InMemoryArchiveStore();
  const written = await writeArchiveObject({ store: archives, key: `pull-${gameId}`, envelope });
  if (!written.ok) throw new Error('test archive was not stored');
  return archives;
}
