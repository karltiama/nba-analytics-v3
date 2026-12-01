import 'dotenv/config';
import { Pool } from 'pg';
import { materializeClosingLines } from '@/lib/prune/closing-lines';
import { evaluatePropsRelationalMutationFence } from '@/lib/prune/env-gate';

/**
 * Materializes closing-line snapshots (last pre-tip row per market) from
 * raw.player_prop_snapshots_v2 into research.prop_decision_lines for all
 * Final games not yet materialized.
 *
 * Safe to re-run: ON CONFLICT DO NOTHING.
 *
 * Usage:
 *   npx tsx scripts/materialize-closing-lines.ts          # dry-run (count only)
 *   npx tsx scripts/materialize-closing-lines.ts --execute # actually insert
 */

function hasFlag(name: string): boolean {
  return process.argv.includes(name);
}

const COUNT_SQL = `
SELECT count(*) AS unmaterialized
FROM (
  SELECT DISTINCT r.game_id, r.player_id, r.sportsbook, r.prop_type, r.side
  FROM raw.player_prop_snapshots_v2 r
  INNER JOIN analytics.games g ON g.game_id = r.game_id::text
  WHERE g.status = 'Final'
    AND g.start_time IS NOT NULL
    AND r.fetched_at < g.start_time
    AND lower(coalesce(r.market_type, '')) = 'over_under'
    AND lower(r.side) IN ('over', 'under')
    AND NOT EXISTS (
      SELECT 1 FROM research.prop_decision_lines m
      WHERE m.game_id = g.game_id
        AND m.player_id = r.player_id::text
        AND m.sportsbook = r.sportsbook
        AND m.prop_type = r.prop_type
        AND m.side = r.side
    )
) sub
`;

async function main() {
  const dbUrl = process.env.SUPABASE_DB_URL;
  if (!dbUrl) throw new Error('Missing SUPABASE_DB_URL');

  const execute = hasFlag('--execute');
  if (execute && !evaluatePropsRelationalMutationFence().allowed) {
    throw new Error('props relational mutations are closed');
  }

  const pool = new Pool({ connectionString: dbUrl });

  try {
    const existing = await pool.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM research.prop_decision_lines`
    );
    console.log(`Existing materialized rows: ${existing.rows[0]?.cnt}`);

    const pending = await pool.query<{ unmaterialized: string }>(COUNT_SQL);
    const count = Number(pending.rows[0]?.unmaterialized ?? '0');
    console.log(`Unmaterialized closing-line keys in raw: ${count}`);

    if (!execute) {
      console.log('Dry run. Re-run with --execute to materialize.');
      return;
    }

    if (count === 0) {
      console.log('Nothing to materialize.');
      return;
    }

    const inserted = await materializeClosingLines(pool);
    console.log(`Materialized ${inserted} rows into research.prop_decision_lines.`);

    const total = await pool.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM research.prop_decision_lines`
    );
    console.log(`Total materialized rows: ${total.rows[0]?.cnt}`);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error('Materialize script failed:', err);
  process.exit(1);
});
