import path from 'node:path';
import { homedir } from 'node:os';
import { DeleteObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { afterAll, describe, expect, it } from 'vitest';
import { createStorageItPgClient, createStorageItS3Client, loadStorageItEnv, type StorageItConfig } from '@/lib/acquisition/storage-it';
import { runArchiveOperation } from '@/lib/historical/props-archive-operator';
import { movementFor, quickBuildObservations, PROPS_OBSERVATION_SCHEMA, type PropsObservationV1 } from '@/lib/historical/props-observation';
import { s3PropsObjectStore } from '@/lib/historical/props-observation-archive';
import { readConsistentSource, readRestoration, restoreArtifact } from '@/lib/historical/props-source-archive';
import { SNAPSHOT_COLUMNS, restorationChecksum, rowsEqual } from '@/lib/historical/props-source-restoration';

const enabled = process.env.COURT_CONTEXT_STORAGE_IT === '1';
const service = enabled ? describe : describe.skip;
const envFile = process.env.COURT_CONTEXT_STORAGE_IT_ENV ?? path.join(homedir(), 'Library/Application Support/court-context-storage-it/storage-it.env');

function observationFromSnapshot(row: Array<string | null>): PropsObservationV1 {
  const cell = (name: string) => row[SNAPSHOT_COLUMNS.indexOf(name as typeof SNAPSHOT_COLUMNS[number])] ?? null;
  return {
    schema: PROPS_OBSERVATION_SCHEMA,
    id: cell('id') ?? '',
    gameId: Number(cell('game_id')),
    playerId: Number(cell('player_id')),
    playerName: cell('player_name'),
    teamId: cell('team_id') == null ? null : Number(cell('team_id')),
    sportsbook: cell('sportsbook'),
    propType: cell('prop_type'),
    marketType: cell('market_type'),
    side: cell('side'),
    lineValue: cell('line_value'),
    oddsAmerican: cell('odds_american') == null ? null : Number(cell('odds_american')),
    oddsDecimal: cell('odds_decimal'),
    impliedProbability: cell('implied_probability'),
    fetchedAt: cell('fetched_at') ?? '',
    observedAt: cell('observed_at'),
    observationClock: cell('observation_clock') === 'RESPONSE_RECEIVED' ? 'RESPONSE_RECEIVED' : null,
    pullRunId: cell('pull_run_id'),
  };
}

service('exact props restoration on isolated storage', () => {
  let config: StorageItConfig;

  afterAll(async () => {
    if (!config) return;
    const pg = createStorageItPgClient(config);
    await pg.connect();
    try {
      await pg.query('DROP TABLE IF EXISTS m10b_synthetic.player_prop_snapshots_v2');
      await pg.query('DROP TABLE IF EXISTS m10b_synthetic.prop_decision_lines');
      await pg.query('DROP TABLE IF EXISTS m10b_synthetic.prop_first_seen_lines');
      await pg.query('DROP TABLE IF EXISTS m10b_restore.player_prop_snapshots_v2');
      await pg.query('DROP TABLE IF EXISTS m10b_restore.prop_decision_lines');
      await pg.query('DROP TABLE IF EXISTS m10b_restore.prop_first_seen_lines');
    } finally {
      await pg.end();
    }
    const s3 = createStorageItS3Client(config);
    for (const prefix of [
      'historical-props/schema=props-source-restoration.v1/game=940001/',
      'historical-props/schema=props-source-restoration.v1/game=940002/',
    ]) {
      const listed = await s3.send(new ListObjectsV2Command({ Bucket: config.s3Bucket, Prefix: prefix }));
      for (const item of listed.Contents ?? []) {
        if (item.Key) await s3.send(new DeleteObjectCommand({ Bucket: config.s3Bucket, Key: item.Key }));
      }
    }
  });

  it('round-trips every stored field, including nulls, and serves movement without an observation archive', async () => {
    config = loadStorageItEnv(envFile);
    const pg = createStorageItPgClient(config);
    await pg.connect();
    try {
      await pg.query('CREATE SCHEMA IF NOT EXISTS m10b_synthetic');
      await pg.query('CREATE SCHEMA IF NOT EXISTS m10b_restore');
      await pg.query('DROP TABLE IF EXISTS m10b_synthetic.player_prop_snapshots_v2');
      await pg.query('DROP TABLE IF EXISTS m10b_synthetic.prop_decision_lines');
      await pg.query('DROP TABLE IF EXISTS m10b_synthetic.prop_first_seen_lines');
      await pg.query('DROP TABLE IF EXISTS m10b_restore.player_prop_snapshots_v2');
      await pg.query('DROP TABLE IF EXISTS m10b_restore.prop_decision_lines');
      await pg.query('DROP TABLE IF EXISTS m10b_restore.prop_first_seen_lines');
      await pg.query(`
        CREATE TABLE m10b_synthetic.player_prop_snapshots_v2 (
          id uuid PRIMARY KEY,
          game_id integer NOT NULL,
          player_id integer NOT NULL,
          player_name text,
          team_id integer,
          sportsbook text,
          prop_type text,
          market_type text,
          side text,
          line_value numeric,
          odds_american integer,
          odds_decimal numeric,
          implied_probability numeric,
          fetched_at timestamptz NOT NULL,
          raw_json jsonb,
          pull_run_id bigint,
          observed_at timestamptz,
          controller_enqueued_at timestamptz,
          provider_updated_at timestamptz,
          observation_clock text
        )
      `);
      await pg.query(`CREATE TABLE m10b_restore.player_prop_snapshots_v2 (LIKE m10b_synthetic.player_prop_snapshots_v2 INCLUDING ALL)`);
      await pg.query(`
        CREATE TABLE m10b_synthetic.prop_decision_lines (
          game_id text NOT NULL,
          player_id text NOT NULL,
          player_name text,
          team_id integer,
          sportsbook text NOT NULL,
          prop_type text NOT NULL,
          market_type text,
          side text NOT NULL,
          line_value numeric,
          odds_american integer,
          odds_decimal numeric,
          implied_probability numeric,
          decision_at timestamptz NOT NULL,
          game_start_time timestamptz NOT NULL,
          materialized_at timestamptz NOT NULL,
          decision_clock text,
          PRIMARY KEY (game_id, player_id, sportsbook, prop_type, side)
        )
      `);
      await pg.query(`CREATE TABLE m10b_restore.prop_decision_lines (LIKE m10b_synthetic.prop_decision_lines INCLUDING ALL)`);
      await pg.query(`
        CREATE TABLE m10b_synthetic.prop_first_seen_lines (
          game_id text NOT NULL,
          player_id text NOT NULL,
          player_name text,
          team_id integer,
          sportsbook text NOT NULL,
          prop_type text NOT NULL,
          market_type text,
          side text NOT NULL,
          line_value numeric,
          odds_american integer,
          odds_decimal numeric,
          implied_probability numeric,
          first_seen_at timestamptz NOT NULL,
          first_seen_clock text NOT NULL,
          game_start_time timestamptz NOT NULL,
          materialized_at timestamptz NOT NULL,
          PRIMARY KEY (game_id, player_id, sportsbook, prop_type, side)
        )
      `);
      await pg.query(`CREATE TABLE m10b_restore.prop_first_seen_lines (LIKE m10b_synthetic.prop_first_seen_lines INCLUDING ALL)`);
      await pg.query(`
        INSERT INTO m10b_synthetic.player_prop_snapshots_v2
        SELECT
          ('00000000-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid,
          940001,
          (g % 50) + 1,
          'Player ' || g::text,
          1,
          'draftkings',
          'points',
          'over_under',
          CASE WHEN g % 2 = 0 THEN 'over' ELSE 'under' END,
          CASE WHEN g % 17 = 0 THEN NULL ELSE 18.50 END,
          -110,
          1.91,
          0.52380952,
          timestamptz '2026-10-21 19:51:47.684771+00' + (g || ' seconds')::interval,
          NULL,
          580,
          timestamptz '2026-10-21 19:51:49.799+00',
          CASE WHEN g % 23 = 0 THEN NULL ELSE timestamptz '2026-10-21 19:51:47.684771+00' END,
          timestamptz '2026-10-21 19:51:40+00',
          'RESPONSE_RECEIVED'
        FROM generate_series(1, 5000) AS g
      `);
      await pg.query(`
        INSERT INTO m10b_synthetic.prop_decision_lines VALUES
          ('940001', '1', 'Player 1', 1, 'draftkings', 'points', 'over_under', 'over', 18.50, -110, 1.91, 0.52380952,
           timestamptz '2026-10-21 21:58:59.703+00', timestamptz '2026-10-21 23:00:00+00', timestamptz '2026-10-22 03:00:00.123456+00', NULL),
          ('940001', '1', 'Player 1', 1, 'draftkings', 'points', 'over_under', 'under', 18.50, -110, 1.91, 0.52380952,
           timestamptz '2026-10-21 21:58:59.703+00', timestamptz '2026-10-21 23:00:00+00', timestamptz '2026-10-22 03:00:00.123456+00', 'RESPONSE_RECEIVED')
      `);
      await pg.query(`
        INSERT INTO m10b_synthetic.prop_first_seen_lines VALUES
          ('940001', '1', 'Player 1', 1, 'draftkings', 'points', 'over_under', 'over', 18.50, -110, 1.91, 0.52380952,
           timestamptz '2026-10-21 19:51:49.799+00', 'RESPONSE_RECEIVED', timestamptz '2026-10-21 23:00:00+00', timestamptz '2026-10-22 03:00:00.123456+00'),
          ('940001', '1', 'Player 1', 1, 'draftkings', 'points', 'over_under', 'under', 18.50, -110, 1.91, 0.52380952,
           timestamptz '2026-10-21 19:51:49.799+00', 'RESPONSE_RECEIVED', timestamptz '2026-10-21 23:00:00+00', timestamptz '2026-10-22 03:00:00.123456+00')
      `);
      await pg.query(`
        INSERT INTO m10b_synthetic.prop_decision_lines
          (game_id, player_id, player_name, team_id, sportsbook, prop_type, market_type, side, line_value, odds_american, odds_decimal, implied_probability, decision_at, game_start_time, materialized_at, decision_clock)
        VALUES
          ('940002', '9', 'Only Research', 1, 'fanduel', 'rebounds', 'over_under', 'over', 6.5, -105, 1.95, 0.512, 
           timestamptz '2026-10-21 20:00:00+00', timestamptz '2026-10-21 23:00:00+00', timestamptz '2026-10-22 03:00:00+00', NULL)
      `);
      await pg.query(`
        INSERT INTO m10b_synthetic.prop_first_seen_lines
          (game_id, player_id, player_name, team_id, sportsbook, prop_type, market_type, side, line_value, odds_american, odds_decimal, implied_probability, first_seen_at, first_seen_clock, game_start_time, materialized_at)
        VALUES
          ('940002', '9', 'Only Research', 1, 'fanduel', 'rebounds', 'over_under', 'over', 6.5, -105, 1.95, 0.512,
           timestamptz '2026-10-21 19:00:00+00', 'RESPONSE_RECEIVED', timestamptz '2026-10-21 23:00:00+00', timestamptz '2026-10-22 03:00:00+00')
      `);

      const relations = {
        snapshotRelation: 'm10b_synthetic.player_prop_snapshots_v2',
        closingRelation: 'm10b_synthetic.prop_decision_lines',
        firstSeenRelation: 'm10b_synthetic.prop_first_seen_lines',
      };
      const extracted = await readConsistentSource(pg, { gameId: '940001', ...relations });
      expect(extracted.snapshots.rowCount).toBe(5000);
      expect(extracted.closing.rowCount).toBe(2);
      expect(extracted.firstSeen.rowCount).toBe(2);
      expect(extracted.provenance).toBe('relational_copy');
      expect(extracted.sourceCoverage).toBe('unavailable');
      const rawJson = SNAPSHOT_COLUMNS.indexOf('raw_json');
      const controller = SNAPSHOT_COLUMNS.indexOf('controller_enqueued_at');
      const clock = extracted.closing.columns.indexOf('decision_clock');
      expect(extracted.snapshots.rows.every((row) => row[rawJson] == null)).toBe(true);
      expect(extracted.snapshots.rows.some((row) => row[controller] == null)).toBe(true);
      expect(extracted.snapshots.rows.some((row) => row[controller] != null)).toBe(true);
      expect(extracted.closing.rows.some((row) => row[clock] == null)).toBe(true);
      expect(extracted.closing.rows.some((row) => row[clock] === 'RESPONSE_RECEIVED')).toBe(true);
      expect(extracted.snapshots.rows[0]?.[SNAPSHOT_COLUMNS.indexOf('line_value')]).toContain('18.5');

      const store = s3PropsObjectStore(createStorageItS3Client(config), config.s3Bucket);
      const attempts = [{ pullRunId: '580', coverage: 'archived' as const }];
      const planned = await runArchiveOperation({
        command: { target: 'isolated', gameId: '940001', mode: 'plan' },
        bucket: config.s3Bucket,
        host: config.pgHost,
        client: pg,
        store,
        attempts,
        claimedPlan: ['580'],
        claimedPullIds: ['580'],
        relations,
      });
      expect(planned.writes).toBe(false);
      expect(planned.pointerStatus).toBe('absent');
      expect(planned.checksum).toBe(restorationChecksum(extracted));
      const executed = await runArchiveOperation({
        command: { target: 'isolated', gameId: '940001', mode: 'execute' },
        bucket: config.s3Bucket,
        host: config.pgHost,
        client: pg,
        store,
        attempts,
        claimedPlan: ['580'],
        claimedPullIds: ['580'],
        relations,
      });
      expect(executed.pointerStatus).toBe('created');
      expect(executed.coverageComplete).toBe(true);
      expect(executed.compressedBytes).toBeGreaterThan(0);
      const repeated = await runArchiveOperation({
        command: { target: 'isolated', gameId: '940001', mode: 'execute' },
        bucket: config.s3Bucket,
        host: config.pgHost,
        client: pg,
        store,
        attempts,
        claimedPlan: ['580'],
        claimedPullIds: ['580'],
        relations,
      });
      expect(repeated.pointerStatus).toBe('idempotent');

      const published = await readRestoration(store, '940001');
      expect(published.pointer.provenance).toBe('relational_copy');
      await restoreArtifact(pg, published.artifact, {
        snapshots: 'm10b_restore.player_prop_snapshots_v2',
        closing: 'm10b_restore.prop_decision_lines',
        firstSeen: 'm10b_restore.prop_first_seen_lines',
      });
      const restored = await readConsistentSource(pg, {
        gameId: '940001',
        snapshotRelation: 'm10b_restore.player_prop_snapshots_v2',
        closingRelation: 'm10b_restore.prop_decision_lines',
        firstSeenRelation: 'm10b_restore.prop_first_seen_lines',
      });
      expect(rowsEqual(restored.snapshots.rows, extracted.snapshots.rows)).toBe(true);
      expect(rowsEqual(restored.closing.rows, extracted.closing.rows)).toBe(true);
      expect(rowsEqual(restored.firstSeen.rows, extracted.firstSeen.rows)).toBe(true);
      expect(restored.snapshots.checksum).toBe(extracted.snapshots.checksum);
      expect(restored.closing.checksum).toBe(extracted.closing.checksum);
      expect(restored.firstSeen.checksum).toBe(extracted.firstSeen.checksum);

      const playerColumn = SNAPSHOT_COLUMNS.indexOf('player_id');
      const sideColumn = SNAPSHOT_COLUMNS.indexOf('side');
      const lineColumn = SNAPSHOT_COLUMNS.indexOf('line_value');
      const playerId = extracted.snapshots.rows.find((row) => row[sideColumn] === 'over' && row[lineColumn] != null)?.[playerColumn];
      const observations = extracted.snapshots.rows
        .filter((row) => row[playerColumn] === playerId && row[lineColumn] != null)
        .map(observationFromSnapshot);
      expect(observations.length).toBeGreaterThan(1);
      const movement = movementFor(observations, {
        gameId: 940001,
        playerId: observations[0]!.playerId,
        sportsbook: 'draftkings',
        propType: 'points',
        side: 'over',
        lineValue: Number(observations[0]!.lineValue),
        oddsAmerican: -110,
        oddsDecimal: 1.91,
      });
      expect(movement).not.toBeNull();
      const quick = quickBuildObservations(observations, {
        pullRunId: '580',
        gameId: 940001,
        sportsbook: 'draftkings',
        propTypes: ['points'],
      });
      expect(quick.length).toBeGreaterThan(0);

      const researchOnly = await runArchiveOperation({
        command: { target: 'isolated', gameId: '940002', mode: 'execute' },
        bucket: config.s3Bucket,
        host: config.pgHost,
        client: pg,
        store,
        attempts: [],
        claimedPlan: [],
        claimedPullIds: [],
        relations,
      });
      expect(researchOnly.snapshotCount).toBe(0);
      expect(researchOnly.closingCount).toBe(1);
      expect(researchOnly.coverageComplete).toBe(false);
      const copied = await readRestoration(store, '940002');
      expect(copied.artifact.snapshots.rowCount).toBe(0);
      expect(copied.artifact.closing.rows[0]?.[copied.artifact.closing.columns.indexOf('decision_clock')]).toBeNull();

      await pg.query(`UPDATE m10b_synthetic.prop_decision_lines SET player_name = 'Changed' WHERE game_id = '940001' AND side = 'over'`);
      const changed = await runArchiveOperation({
        command: { target: 'isolated', gameId: '940001', mode: 'verify' },
        bucket: config.s3Bucket,
        host: config.pgHost,
        client: pg,
        store,
        attempts,
        claimedPlan: ['580'],
        claimedPullIds: ['580'],
        relations,
      });
      expect(changed.pointerStatus).toBe('source_changed');
      await expect(runArchiveOperation({
        command: { target: 'isolated', gameId: '940001', mode: 'execute' },
        bucket: config.s3Bucket,
        host: config.pgHost,
        client: pg,
        store,
        attempts,
        claimedPlan: ['580'],
        claimedPullIds: ['580'],
        relations,
      })).rejects.toThrow(/not replaced/);
      const still = await readRestoration(store, '940001');
      expect(still.pointer.checksum).toBe(published.pointer.checksum);
      await expect(readConsistentSource(pg, { gameId: '940001', ...relations, maxLogicalBytes: 32 })).rejects.toThrow(/exceeds the cap/);
      await pg.query('ALTER TABLE m10b_synthetic.prop_decision_lines ADD COLUMN extra_note text');
      await expect(readConsistentSource(pg, { gameId: '940001', ...relations })).rejects.toThrow(/schema changed/);
    } finally {
      await pg.end();
    }
  }, 120_000);
});
