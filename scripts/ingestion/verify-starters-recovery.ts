/**
 * Read-only post-write verification for bounded starters recovery (M.0B canary step 4–5).
 * For each written game: Final/season identity, exactly 5+5 rows with recovery provenance,
 * S3 object + metadata checksum, envelope read-back checksums, and archive → rows equality.
 *
 *   STARTERS_RECOVERY_DATABASE_URL=<court_context_ingestion login> NBA_DATA_BUCKET=<bucket> \
 *     npx tsx scripts/ingestion/verify-starters-recovery.ts --summary reports/trial/starters-recovery/execute-<run>.json
 *   ... --game-id <id> --archive-key <key> --body-sha256 <sha>
 *
 * Database reads run inside BEGIN READ ONLY. S3 is GET/HEAD only. Exit 0 only if every check passes.
 */
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { S3AcqArchiveStore } from '@/lib/acquisition/s3-store';
import { loadPartialIdentityIndex, type SqlQuery } from '@/lib/identity/player-identity-store';
import { StartersRecoveryPlanError, verifyRecoveredGame, type StartersRecoverySummary } from '@/lib/postgame/starters-recovery';
import { createLambdaPgPool } from '@/lib/runtime/lambda-pg-pool';
import { assertRecoveryDatabaseUrl } from './backfill-game-starters-2026';

function arg(name: string): string | null {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1]!.startsWith('--') ? process.argv[i + 1]! : null;
}

async function main(): Promise<void> {
  const url = assertRecoveryDatabaseUrl(process.env.STARTERS_RECOVERY_DATABASE_URL);
  const bucket = (process.env.NBA_DATA_BUCKET ?? '').trim();
  if (!bucket) throw new StartersRecoveryPlanError('NBA_DATA_BUCKET is required');
  let targets: Array<{ gameId: string; archiveKey: string; bodySha256: string }>;
  const summaryPath = arg('--summary');
  if (summaryPath) {
    const summary = JSON.parse(readFileSync(summaryPath, 'utf8')) as StartersRecoverySummary;
    targets = summary.outcomes
      .filter((o) => o.action === 'ready_written' && o.archiveKey && o.bodySha256)
      .map((o) => ({ gameId: o.gameId, archiveKey: o.archiveKey!, bodySha256: o.bodySha256! }));
  } else {
    const gameId = arg('--game-id');
    const archiveKey = arg('--archive-key');
    const bodySha256 = arg('--body-sha256');
    if (!gameId || !archiveKey || !bodySha256) throw new StartersRecoveryPlanError('pass --summary <file> or --game-id, --archive-key and --body-sha256');
    targets = [{ gameId, archiveKey, bodySha256 }];
  }
  if (targets.length === 0) throw new StartersRecoveryPlanError('nothing to verify (no ready_written outcomes)');

  const pool = createLambdaPgPool({ SUPABASE_DB_URL: url });
  const client = await pool.connect();
  const store = new S3AcqArchiveStore({ bucket });
  let failed = 0;
  try {
    await client.query('begin read only');
    const q: SqlQuery = async (text, params) => client.query(text, params);
    for (const t of targets) {
      const result = await verifyRecoveredGame({
        query: async (text, params) => {
          const r = await client.query(text, params);
          return { rows: r.rows, rowCount: r.rowCount };
        },
        store,
        ...t,
        resolveIdentityIndex: (ids) => loadPartialIdentityIndex(q, 'balldontlie', ids),
        now: () => new Date(),
      });
      if (!result.ok) failed += 1;
      console.log(JSON.stringify({ gameId: t.gameId, ok: result.ok, checks: result.checks }));
    }
    await client.query('rollback');
  } finally {
    client.release();
    await pool.end().catch(() => undefined);
  }
  console.error(`${failed === 0 ? 'PASS' : 'FAIL'} ${targets.length - failed}/${targets.length} games verified`);
  process.exitCode = failed === 0 ? 0 : 2;
}

main().catch((err) => {
  console.error(err instanceof Error ? `${err.name}: ${err.message}` : err);
  process.exitCode = 1;
});
