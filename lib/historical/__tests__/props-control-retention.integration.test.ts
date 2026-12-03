/**
 * Isolated props control retention against local Postgres/MinIO.
 * Does not reset the storage-it environment; uses disposable game ids.
 */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  createStorageItPgClient,
  loadStorageItEnv,
  type StorageItConfig,
} from '@/lib/acquisition/storage-it';
import { runPropsControlRetention } from '@/lib/historical/props-control-retention';

const envFile = process.env.COURT_CONTEXT_STORAGE_IT_ENV
  ?? path.join(homedir(), 'Library/Application Support/court-context-storage-it/storage-it.env');
const enabled = process.env.COURT_CONTEXT_STORAGE_IT === '1' || existsSync(envFile);
const GAME_OK = '951001';
const GAME_HOLD = '951002';

describe.skipIf(!enabled)('props control retention on isolated storage', () => {
  let config: StorageItConfig;

  afterAll(async () => {
    if (!config) return;
    const pg = createStorageItPgClient(config);
    await pg.connect();
    try {
      await pg.query(`DELETE FROM raw.player_prop_game_runs WHERE game_id IN ($1, $2)`, [GAME_OK, GAME_HOLD]);
      await pg.query(
        `DELETE FROM raw.player_prop_pull_runs
          WHERE pull_run_id IN (
            SELECT pull_run_id FROM raw.player_prop_pull_runs
             WHERE game_ids_queried && ARRAY[$1, $2]::text[]
          )`,
        [GAME_OK, GAME_HOLD],
      );
      await pg.query(
        `DELETE FROM raw.player_prop_daily_attempts
          WHERE et_day < ((now() AT TIME ZONE 'America/New_York')::date - 30)`,
      );
    } finally {
      await pg.end();
    }
  });

  it('expires historically preserved aged rows and keeps unfinalized rows', async () => {
    config = loadStorageItEnv(envFile);
    const pg = createStorageItPgClient(config);
    await pg.connect();
    try {
      await pg.query('CREATE SCHEMA IF NOT EXISTS raw');
      await pg.query(`
        CREATE TABLE IF NOT EXISTS raw.player_prop_pull_runs (
          pull_run_id bigserial PRIMARY KEY,
          pulled_at timestamptz NOT NULL DEFAULT now(),
          provider text NOT NULL DEFAULT 'balldontlie',
          game_ids_queried text[],
          status text NOT NULL DEFAULT 'started',
          completed_at timestamptz
        )
      `);
      await pg.query(`
        CREATE TABLE IF NOT EXISTS raw.player_prop_game_runs (
          pull_run_id bigint NOT NULL REFERENCES raw.player_prop_pull_runs(pull_run_id),
          game_id text NOT NULL,
          status text NOT NULL DEFAULT 'started',
          archive_status text NOT NULL DEFAULT 'pending',
          archive_key text,
          started_at timestamptz NOT NULL DEFAULT now(),
          completed_at timestamptz,
          PRIMARY KEY (pull_run_id, game_id)
        )
      `);
      await pg.query(`
        CREATE TABLE IF NOT EXISTS raw.player_prop_daily_attempts (
          et_day date PRIMARY KEY,
          attempts integer NOT NULL DEFAULT 0,
          updated_at timestamptz NOT NULL DEFAULT now()
        )
      `);

      const pullOk = await pg.query(
        `INSERT INTO raw.player_prop_pull_runs (game_ids_queried, status, completed_at)
         VALUES (ARRAY[$1]::text[], 'success', now() - interval '20 days')
         RETURNING pull_run_id::text`,
        [GAME_OK],
      );
      const pullHold = await pg.query(
        `INSERT INTO raw.player_prop_pull_runs (game_ids_queried, status, completed_at)
         VALUES (ARRAY[$1]::text[], 'success', now() - interval '20 days')
         RETURNING pull_run_id::text`,
        [GAME_HOLD],
      );
      await pg.query(
        `INSERT INTO raw.player_prop_game_runs
           (pull_run_id, game_id, status, archive_status, archive_key, completed_at)
         VALUES
           ($1::bigint, $2, 'success', 'archived', 'pull-ok', now() - interval '20 days'),
           ($3::bigint, $4, 'success', 'archived', 'pull-hold', now() - interval '20 days')`,
        [pullOk.rows[0].pull_run_id, GAME_OK, pullHold.rows[0].pull_run_id, GAME_HOLD],
      );
      await pg.query(
        `INSERT INTO raw.player_prop_daily_attempts (et_day, attempts)
         VALUES (((now() AT TIME ZONE 'America/New_York')::date - 40), 3)
         ON CONFLICT (et_day) DO UPDATE SET attempts = EXCLUDED.attempts`,
      );

      const before = await pg.query(
        `SELECT game_id FROM raw.player_prop_game_runs WHERE game_id IN ($1, $2) ORDER BY game_id`,
        [GAME_OK, GAME_HOLD],
      );
      expect(before.rows.map((row) => row.game_id)).toEqual([GAME_OK, GAME_HOLD]);

      const archived: string[] = [];
      const run = await runPropsControlRetention({
        env: {
          PROPS_CONTROL_RETENTION: 'execute',
          PROPS_CONTROL_RETENTION_EXECUTE: 'authorized',
        },
        historicallyPreservedGameIds: new Set([GAME_OK]),
        archiveMetadata: async (runs) => {
          for (const row of runs) archived.push(row.gameId);
        },
        verifyPullArchives: async () => ({ ok: true }),
        query: async (sql, params) => {
          const result = await pg.query(sql, params as never[]);
          return { rows: result.rows };
        },
      });

      expect(run.status).toBe('executed');
      expect(run.eligible).toBeGreaterThanOrEqual(1);
      expect(archived).toContain(GAME_OK);
      expect(archived).not.toContain(GAME_HOLD);

      const after = await pg.query(
        `SELECT game_id FROM raw.player_prop_game_runs WHERE game_id IN ($1, $2) ORDER BY game_id`,
        [GAME_OK, GAME_HOLD],
      );
      expect(after.rows.map((row) => row.game_id)).toEqual([GAME_HOLD]);

      const repeat = await runPropsControlRetention({
        env: {
          PROPS_CONTROL_RETENTION: 'execute',
          PROPS_CONTROL_RETENTION_EXECUTE: 'authorized',
        },
        historicallyPreservedGameIds: new Set([GAME_OK]),
        archiveMetadata: async () => undefined,
        verifyPullArchives: async () => ({ ok: true }),
        query: async (sql, params) => {
          const result = await pg.query(sql, params as never[]);
          return { rows: result.rows };
        },
      });
      expect(repeat.eligible).toBe(0);
    } finally {
      await pg.end();
    }
  });
});
