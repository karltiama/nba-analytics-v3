/**
 * Archive the offline November 14 population into isolated MinIO.
 * One game at a time. A verified journal entry is not republished.
 * This process refuses any connection that is not 127.0.0.1.
 */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import pg from 'pg';
import { createStorageItS3Client, loadStorageItEnv } from '@/lib/acquisition/storage-it';
import { runArchiveOperation } from '@/lib/historical/props-archive-operator';
import { PropsArchiveError, s3PropsObjectStore, type PropsObjectStore } from '@/lib/historical/props-observation-archive';
import { reconciliationChecksumSql, reconciliationSessionSql, type ReconciliationRelation } from '@/lib/historical/props-reconciliation';

const BACKUP_ID = 'cc-pg-logical-20261114T191459Z';
const BACKUP_SHA = '5794d3c86dc6bd154dbaa41d652d8329d6307f8b3ea87996db081d22da4e9cad';
const CANARY = '21717922';
const KEPT = new Set(['21717855', '21717922', '21718094', '21718095', '21718096', '21718097', '21718098', '21718099', '21718100', '21718101', '21718102', '21718103']);
const OUT = '/tmp/m10e';

function envValue(text: string, key: string): string {
  for (const line of text.split('\n')) {
    if (line.startsWith(`${key}=`)) return line.slice(key.length + 1).trim();
  }
  throw new Error(`missing ${key}`);
}

function counting(inner: PropsObjectStore): { store: PropsObjectStore; count: () => number } {
  let requests = 0;
  return {
    count: () => requests,
    store: {
      putIfAbsent: async (key, body, contentType) => { requests += 1; return inner.putIfAbsent(key, body, contentType); },
      putPointer: async (key, body, match) => { requests += 1; return inner.putPointer(key, body, match); },
      get: async (key, maxBytes) => { requests += 1; return inner.get(key, maxBytes); },
    },
  };
}

type Journal = {
  gameId: string;
  status: 'verified' | 'blocked';
  checksum?: string;
  snapshotCount?: number;
  closingCount?: number;
  firstSeenCount?: number;
  logicalBytes?: number | null;
  compressedBytes?: number | null;
  requests?: number;
  elapsedMs?: number;
  rss?: number;
  blocker?: string;
  checksumsMatch?: boolean;
  population?: string;
};

function populationFor(gameId: string, snapshots: number): string {
  if (gameId === CANARY) return 'verified_production_canary';
  if (KEPT.has(gameId)) return 'retained_postgres_inventory';
  if (snapshots > 0) return 'additional_historical_snapshots';
  return 'retained_research';
}

async function main(): Promise<void> {
  mkdirSync(OUT, { recursive: true });
  const envFile = path.join(homedir(), 'Library/Application Support/court-context-storage-it/storage-it.env');
  const config = loadStorageItEnv(envFile);
  const secret = readFileSync(envFile, 'utf8');
  const client = new pg.Client({
    host: '127.0.0.1',
    port: 55432,
    database: 'court_context_m10d_offline',
    user: envValue(secret, 'PGUSER'),
    password: envValue(secret, 'PGPASSWORD'),
    ssl: false,
    connectionTimeoutMillis: 8000,
    query_timeout: 120000,
  });
  await client.connect();
  const guard = await client.query<{ database: string; addr: string }>(`SELECT current_database() AS database, inet_server_addr()::text AS addr`);
  if (guard.rows[0]?.database !== 'court_context_m10d_offline' || guard.rows[0]?.addr !== '127.0.0.1/32') {
    throw new Error('refusing to archive because the database is not the offline loopback');
  }
  await client.query('CREATE EXTENSION IF NOT EXISTS pgcrypto');
  for (const statement of reconciliationSessionSql()) await client.query(statement);
  await client.query(`CREATE SCHEMA IF NOT EXISTS m10e_edge`);
  await client.query(`DROP TABLE IF EXISTS m10e_edge.sample`);
  await client.query(`
    CREATE TABLE m10e_edge.sample (
      game_id integer,
      id uuid,
      note text,
      amount numeric,
      seen_at timestamptz
    )
  `);
  await client.query(`
    INSERT INTO m10e_edge.sample VALUES
      (1, '6f1e8c2a-9b34-4d5e-8f70-123456789abc', NULL, 20.5, '2026-10-21 21:58:59.703+00'),
      (1, '7a2e8c2a-9b34-4d5e-8f70-123456789abd', 'José "Neto" \\ path', 2.6799999999999997, NULL)
  `);
  const edgeSql = `SELECT encode(sha256(convert_to(body, 'UTF8')), 'hex') AS checksum
    FROM (
      SELECT COALESCE(string_agg('[' || array_to_string(ARRAY[
        CASE WHEN id IS NULL THEN 'null' ELSE to_json(id::text)::text END,
        CASE WHEN note IS NULL THEN 'null' ELSE to_json(note::text)::text END,
        CASE WHEN amount IS NULL THEN 'null' ELSE to_json(amount::text)::text END,
        CASE WHEN seen_at IS NULL THEN 'null' ELSE to_json(seen_at::text)::text END
      ], ',') || ']', E'\\n' ORDER BY id::text), '') || E'\\n' AS body
      FROM m10e_edge.sample WHERE game_id = 1
    ) AS hashed`;
  const edgeDb = await client.query<{ checksum: string }>(edgeSql);
  const edgeRows = await client.query<Record<string, string | null>>(`SELECT id::text, note::text, amount::text, seen_at::text FROM m10e_edge.sample WHERE game_id = 1 ORDER BY id::text`);
  const { relationChecksum } = await import('@/lib/historical/props-source-restoration');
  const edgeNode = relationChecksum(edgeRows.rows.map((row) => [row.id, row.note, row.amount, row.seen_at]));
  writeFileSync(`${OUT}/edge.json`, `${JSON.stringify({ db: edgeDb.rows[0]?.checksum, node: edgeNode, match: edgeDb.rows[0]?.checksum === edgeNode }, null, 2)}\n`);

  const games = await client.query<{ game_id: string }>(`
    SELECT game_id FROM (
      SELECT game_id::text AS game_id FROM raw.player_prop_snapshots_v2
      UNION SELECT game_id FROM research.prop_decision_lines
      UNION SELECT game_id FROM research.prop_first_seen_lines
    ) AS ids ORDER BY game_id
  `);
  const done = new Set<string>();
  try {
    for (const line of readFileSync(`${OUT}/journal.jsonl`, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const parsed = JSON.parse(line) as Journal;
      if (parsed.status === 'verified' || parsed.status === 'blocked') done.add(parsed.gameId);
    }
  } catch {
    // A missing journal starts at the first game.
  }
  const s3 = createStorageItS3Client(config);
  const counted = counting(s3PropsObjectStore(s3, config.s3Bucket));
  let peakRss = 0;
  const kinds: ReconciliationRelation[] = ['snapshots', 'closing', 'firstSeen'];
  for (const game of games.rows) {
    if (done.has(game.game_id)) continue;
    const started = Date.now();
    const before = counted.count();
    const command = { target: 'isolated' as const, gameId: game.game_id, mode: 'execute' as const };
    try {
      const executed = await runArchiveOperation({
        command,
        bucket: config.s3Bucket,
        host: config.pgHost,
        client,
        store: counted.store,
        attempts: [],
        claimedPlan: [],
        claimedPullIds: [],
      });
      const verified = await runArchiveOperation({
        command: { ...command, mode: 'verify' },
        bucket: config.s3Bucket,
        host: config.pgHost,
        client,
        store: counted.store,
        attempts: [],
        claimedPlan: [],
        claimedPullIds: [],
      });
      let checksumsMatch = verified.pointerStatus === 'verified' && verified.checksum === executed.checksum;
      for (const kind of kinds) {
        const found = await client.query<{ checksum: string }>(reconciliationChecksumSql(kind), [kind === 'snapshots' ? Number(game.game_id) : game.game_id]);
        const expected = kind === 'snapshots' ? executed.snapshotChecksum : kind === 'closing' ? executed.closingChecksum : executed.firstSeenChecksum;
        if (found.rows[0]?.checksum !== expected) checksumsMatch = false;
      }
      const rss = process.memoryUsage().rss;
      peakRss = Math.max(peakRss, rss);
      const entry: Journal = {
        gameId: game.game_id,
        status: checksumsMatch ? 'verified' : 'blocked',
        checksum: executed.checksum,
        snapshotCount: executed.snapshotCount,
        closingCount: executed.closingCount,
        firstSeenCount: executed.firstSeenCount,
        logicalBytes: executed.logicalBytes,
        compressedBytes: executed.compressedBytes,
        requests: counted.count() - before,
        elapsedMs: Date.now() - started,
        rss,
        checksumsMatch,
        population: populationFor(game.game_id, executed.snapshotCount),
        ...(checksumsMatch ? {} : { blocker: 'server checksum differed from the archive checksum' }),
      };
      appendFileSync(`${OUT}/journal.jsonl`, `${JSON.stringify(entry)}\n`);
      if (!checksumsMatch) continue;
      await s3.send(new PutObjectCommand({
        Bucket: config.s3Bucket,
        Key: `offline-prep/backup_id=${BACKUP_ID}/game=${game.game_id}/provenance.json`,
        Body: `${JSON.stringify({
          backupId: BACKUP_ID,
          backupSha256: BACKUP_SHA,
          gameId: game.game_id,
          provenance: 'november-14-logical-backup',
          productionReconciliation: game.game_id === CANARY ? 'prior independent reconciliation' : 'not performed',
          checksum: executed.checksum,
          population: entry.population,
        })}\n`,
        ContentType: 'application/json',
      }));
    } catch (error) {
      const blocker = error instanceof PropsArchiveError
        ? `${error.code}: ${error.message}`
        : (error instanceof Error ? error.message : 'archive failed');
      const rss = process.memoryUsage().rss;
      peakRss = Math.max(peakRss, rss);
      appendFileSync(`${OUT}/journal.jsonl`, `${JSON.stringify({
        gameId: game.game_id,
        status: 'blocked',
        blocker,
        elapsedMs: Date.now() - started,
        rss,
        requests: counted.count() - before,
      })}\n`);
    }
  }
  const lines = readFileSync(`${OUT}/journal.jsonl`, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Journal);
  const summary = {
    backupId: BACKUP_ID,
    backupSha256: BACKUP_SHA,
    games: games.rows.length,
    verified: lines.filter((line) => line.status === 'verified').length,
    blocked: lines.filter((line) => line.status === 'blocked').length,
    logicalBytes: lines.reduce((sum, line) => sum + (line.logicalBytes ?? 0), 0),
    compressedBytes: lines.reduce((sum, line) => sum + (line.compressedBytes ?? 0), 0),
    snapshotRows: lines.reduce((sum, line) => sum + (line.snapshotCount ?? 0), 0),
    closingRows: lines.reduce((sum, line) => sum + (line.closingCount ?? 0), 0),
    firstSeenRows: lines.reduce((sum, line) => sum + (line.firstSeenCount ?? 0), 0),
    peakRss,
    edgeMatch: edgeDb.rows[0]?.checksum === edgeNode,
  };
  writeFileSync(`${OUT}/summary.json`, `${JSON.stringify(summary, null, 2)}\n`);
  await client.end();
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : 'offline batch failed';
  process.stderr.write(`${message.replace(/postgres(?:ql)?:\/\/\S+/gi, '[redacted]')}\n`);
  process.exitCode = 1;
});
