/**
 * Bounded reads of research.v_player_game_outcomes.
 * Off unless the relational reader is explicitly enabled.
 * A Supabase host is refused unless this process was given an approved egress host.
 */
import type { PlayerOutcomeFixture } from '@/lib/historical/props-restoration-eval';

export const OUTCOME_QUERY_LIMIT = 5_000;

export const PLAYER_OUTCOME_SQL = `
SELECT game_id::text AS game_id,
       player_id::text AS player_id,
       pts, reb, ast, threes, pra, pa, pr, ra
FROM research.v_player_game_outcomes
WHERE game_id::text = ANY($1::text[])
ORDER BY game_id, player_id
LIMIT $2
`.trim();

export type OutcomeReaderMode = 'off' | 'loopback' | 'approved';

export function outcomeReaderMode(env: NodeJS.ProcessEnv = process.env): OutcomeReaderMode {
  const source = env.HISTORICAL_OUTCOME_SOURCE;
  const enabled = env.HISTORICAL_OUTCOME_READER === 'enabled' || source === 'loopback';
  if (source !== 'relational' && source !== 'loopback') return 'off';
  if (!enabled) return 'off';
  let host = '';
  try { host = new URL(env.SUPABASE_DB_URL ?? '').hostname; } catch { return 'off'; }
  if (host === '127.0.0.1' || host === 'localhost') return 'loopback';
  if (host.endsWith('.supabase.co') || host.includes('pooler.supabase.com')) {
    if (env.HISTORICAL_OUTCOME_EGRESS === 'approved' && env.HISTORICAL_OUTCOME_HOST === host) return 'approved';
    return 'off';
  }
  if (env.HISTORICAL_OUTCOME_EGRESS === 'approved' && env.HISTORICAL_OUTCOME_HOST === host) return 'approved';
  return 'off';
}

type Query = (sql: string, params: readonly unknown[]) => Promise<readonly Record<string, unknown>[]>;

export async function loadRelationalOutcomes(input: {
  env?: NodeJS.ProcessEnv;
  gameIds: readonly string[];
  query: Query;
  limit?: number;
}): Promise<PlayerOutcomeFixture[]> {
  const mode = outcomeReaderMode(input.env);
  if (mode === 'off') return [];
  const ids = [...new Set(input.gameIds.map((id) => id.trim()).filter((id) => /^[0-9]+$/.test(id)))];
  if (ids.length === 0) return [];
  const limit = Math.min(Math.max(input.limit ?? OUTCOME_QUERY_LIMIT, 1), OUTCOME_QUERY_LIMIT);
  const rows = await input.query(PLAYER_OUTCOME_SQL, [ids, limit]);
  return rows.map((row) => ({
    gameId: String(row.game_id),
    playerId: String(row.player_id),
    pts: numberOrNull(row.pts),
    reb: numberOrNull(row.reb),
    ast: numberOrNull(row.ast),
    threes: numberOrNull(row.threes),
    pra: numberOrNull(row.pra),
    pa: numberOrNull(row.pa),
    pr: numberOrNull(row.pr),
    ra: numberOrNull(row.ra),
  }));
}

function numberOrNull(value: unknown): number | null {
  if (value == null) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}
