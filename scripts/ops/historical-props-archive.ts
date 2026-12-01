/**
 * One historical game. Isolated target only.
 *
 *   npx tsx scripts/ops/historical-props-archive.ts --target isolated --game 940001 --plan
 *   npx tsx scripts/ops/historical-props-archive.ts --target isolated --game 940001 --execute
 *   npx tsx scripts/ops/historical-props-archive.ts --target isolated --game 940001 --verify
 *
 * `--target production` is refused. This process does not read production credentials.
 */

import path from 'node:path';
import { homedir } from 'node:os';
import pg from 'pg';
import { createStorageItS3Client, loadStorageItEnv } from '../../lib/acquisition/storage-it';
import { runArchiveOperation, parseArchiveArgs } from '../../lib/historical/props-archive-operator';
import { s3PropsObjectStore } from '../../lib/historical/props-observation-archive';
import type { DatabaseAttempt } from '../../lib/historical/props-coverage';

async function loadAttempts(client: import('pg').ClientBase, gameId: string): Promise<DatabaseAttempt[]> {
  const present = await client.query<{ name: string | null }>(`SELECT to_regclass('raw.player_prop_game_runs')::text AS name`);
  if (!present.rows[0]?.name) return [];
  const runs = await client.query<{ pull_run_id: string; status: string; archive_status: string }>(
    `SELECT pull_run_id::text, status, archive_status
       FROM raw.player_prop_game_runs
      WHERE game_id = $1
      ORDER BY pull_run_id`,
    [gameId]
  );
  return runs.rows.map((run) => {
    let coverage: DatabaseAttempt['coverage'] = 'pending';
    if (run.archive_status === 'archived') coverage = 'archived';
    else if (run.status === 'error' || run.status === 'failed' || run.archive_status === 'failed') coverage = 'failed';
    return { pullRunId: run.pull_run_id, coverage };
  });
}

async function main(): Promise<void> {
  const command = parseArchiveArgs(process.argv.slice(2));
  if (command.target !== 'isolated') {
    throw new Error('production archival is not authorized');
  }
  const envFile = process.env.COURT_CONTEXT_STORAGE_IT_ENV ?? path.join(homedir(), 'Library/Application Support/court-context-storage-it/storage-it.env');
  const config = loadStorageItEnv(envFile);
  const client = new pg.Client({
    host: config.pgHost,
    port: config.pgPort,
    database: config.pgDatabase,
    user: config.pgUser,
    password: config.pgPassword,
    ssl: false,
    connectionTimeoutMillis: 8000,
    query_timeout: 8000,
  });
  try {
    await client.connect();
    const attempts = await loadAttempts(client, command.gameId);
    const ids = attempts.map((attempt) => attempt.pullRunId);
    const planned = attempts.filter((attempt) => attempt.coverage !== 'post_tip').map((attempt) => attempt.pullRunId);
    const result = await runArchiveOperation({
      command,
      bucket: config.s3Bucket,
      host: config.pgHost,
      client,
      store: s3PropsObjectStore(createStorageItS3Client(config), config.s3Bucket),
      attempts,
      claimedPlan: planned,
      claimedPullIds: ids,
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } finally {
    await client.end().catch(() => undefined);
  }
}

if (process.argv[1]?.endsWith('historical-props-archive.ts')) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'archival command failed';
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  });
}
