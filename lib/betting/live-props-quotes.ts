/**
 * Pregame quotes for the follow-live game card.
 *
 * Production ingestion publishes current boards to S3 (CURRENT_PROPS_SOURCE=s3);
 * analytics.player_props_current stopped receiving rows in Nov 2026, so the
 * card read nothing. With the S3 source the card reads the game's last
 * pregame board, which stays in S3 after tip.
 */
import { query } from '@/lib/db';
import { LIVE_PROP_TYPES, type PropQuoteRow } from '@/lib/betting/live-props';
import { currentPropsSource } from '@/lib/props/s3-current-board/source';
import { defaultCurrentBoardStore, readCurrentBoard, type CurrentBoardStore } from '@/lib/props/s3-current-board/read';
import { websiteCurrentBoardStore } from '@/lib/props/s3-current-board/website-store';

const LIVE_PROP_TYPE_SET = new Set(LIVE_PROP_TYPES);

export class LivePropQuotesUnavailableError extends Error {}

/**
 * Returns [] when the game simply has no board. Throws LivePropQuotesUnavailableError
 * when the board exists but could not be read, so the card says "temporarily
 * unavailable" instead of "no pregame lines".
 */
export async function loadLivePropQuotes(args: {
  gameId: string;
  now: Date;
  env?: { CURRENT_PROPS_SOURCE?: string; [name: string]: string | undefined };
  /** Tests only. Production uses the website's read-only S3 store. */
  store?: CurrentBoardStore;
}): Promise<PropQuoteRow[]> {
  const env = args.env ?? process.env;
  if (currentPropsSource(env) !== 's3') return loadFromPostgres(args.gameId);
  const store = args.store ?? websiteCurrentBoardStore(env) ?? defaultCurrentBoardStore();
  return loadFromCurrentBoard({ gameId: args.gameId, now: args.now, store });
}

async function loadFromCurrentBoard(args: { gameId: string; now: Date; store: CurrentBoardStore }): Promise<PropQuoteRow[]> {
  const board = await readCurrentBoard({
    store: args.store,
    gameId: args.gameId,
    now: args.now.toISOString(),
    includeStale: true,
    allowAfterTip: true,
  });
  if (!board.available) {
    if (board.reason === 'missing') return [];
    throw new LivePropQuotesUnavailableError(`current board ${board.reason} for game ${args.gameId}`);
  }
  const rows = board.rows.filter((row) =>
    row.line != null
    && row.marketType.toLowerCase() === 'over_under'
    && LIVE_PROP_TYPE_SET.has(row.propType));
  if (rows.length === 0) return [];
  const names = new Map<string, string | null>();
  try {
    const players = await query<{ player_id: string; full_name: string | null }>(
      `SELECT player_id::text AS player_id, full_name FROM analytics.players WHERE player_id::text = ANY($1::text[])`,
      [[...new Set(rows.map((row) => row.playerId))]],
    );
    for (const player of Array.isArray(players) ? players : []) names.set(String(player.player_id), player.full_name ?? null);
  } catch {
    // Names also come from the live box score.
  }
  return rows.map((row) => ({
    playerId: row.playerId,
    playerName: names.get(row.playerId) ?? null,
    sportsbook: row.sportsbook,
    propType: row.propType,
    lineValue: row.line as number,
    side: row.side,
    oddsAmerican: row.oddsAmerican,
    oddsDecimal: row.oddsDecimal,
  }));
}

async function loadFromPostgres(gameId: string): Promise<PropQuoteRow[]> {
  const quotes = await query<{
    player_id: string;
    player_name: string | null;
    sportsbook: string;
    prop_type: string;
    line_value: string;
    side: string;
    odds_american: number | null;
    odds_decimal: string | null;
  }>(
    `SELECT p.player_id::text AS player_id, p.player_name, p.sportsbook, p.prop_type,
            p.line_value::text AS line_value, p.side, p.odds_american, p.odds_decimal::text AS odds_decimal
     FROM analytics.player_props_current p
     WHERE p.game_id::text = $1
       AND lower(coalesce(p.market_type, '')) = 'over_under'
       AND p.prop_type = ANY($2)`,
    [gameId, LIVE_PROP_TYPES],
  );
  return quotes.map((r) => ({
    playerId: r.player_id,
    playerName: r.player_name,
    sportsbook: r.sportsbook,
    propType: r.prop_type,
    lineValue: Number(r.line_value),
    side: r.side,
    oddsAmerican: r.odds_american,
    oddsDecimal: r.odds_decimal == null ? null : Number(r.odds_decimal),
  }));
}
