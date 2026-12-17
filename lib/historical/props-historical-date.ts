/**
 * Props Explorer for a whole past date (no game picked) on HISTORICAL_PROPS_SOURCE=s3_historical.
 *
 * Each game is served from whichever archive owns it (finalized research or source
 * restoration), in tip-off order. The first pass asks every game for its match count
 * only (limit 0), which reads the small research/restoration artifact and never the
 * large observation archive. The second pass asks only the games that overlap the
 * requested page for their rows, so movement is computed just for rows on screen.
 */
import { resolveEvTrack } from '@/lib/betting/ev-selection-policy';
import type { PropsExplorerRow } from '@/lib/betting/props-explorer-serving';
import type { HistoricalUnavailableGame } from '@/lib/betting/props-explorer-historical-closing';
import { selectHistoricalPopulation } from '@/lib/historical/props-historical-selection';
import { serveFinalizedHistorical } from '@/lib/historical/props-finalized-serving';
import { serveHistoricalRestoration } from '@/lib/historical/props-restoration-product';
import { PROPS_ARCHIVE_MAX_GAMES_PER_QUERY } from '@/lib/historical/props-observation';
import type { PropsObjectStore } from '@/lib/historical/props-observation-archive';

export type HistoricalDateGame = { gameId: string; awayAbbr: string | null; homeAbbr: string | null };

export type HistoricalDateInput = {
  dateEt: string;
  playerName?: string;
  propType?: string;
  side?: string;
  sportsbook?: string;
  marketType?: string;
  sort?: string;
  dirAsc?: boolean;
  limit: number;
  offset: number;
  store: PropsObjectStore;
  /** Games whose tip-off falls on dateEt (America/New_York), in tip-off order. */
  loadGames: (dateEt: string) => Promise<HistoricalDateGame[]>;
  playerNames?: (playerIds: string[]) => Promise<Map<string, string>>;
};

type GameServe = (game: HistoricalDateGame, offset: number, limit: number) => Promise<{
  rows: PropsExplorerRow[];
  totalMatching: number;
  unavailableGames?: { gameId: string; reason: string }[];
}>;

/** Each finalized count reads ~1-1.5 MB (research plus the hashed source object). */
const COUNT_CONCURRENCY = 6;

async function mapBounded<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await fn(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

export async function serveHistoricalDate(input: HistoricalDateInput) {
  const base = {
    marketContext: 'historical' as const,
    sourceTable: 's3.props_research' as const,
    lineLabel: 'Historical closing line',
    dateEt: input.dateEt,
    evSelectedTrack: resolveEvTrack(),
    calibrationVersion: null,
    evFetchCap: null,
    sort: input.sort ?? 'snapshot_at',
    selectedGame: null,
    priceScope: (input.sportsbook ?? '').split(',').map((book) => book.trim()).filter(Boolean).length === 1 ? 'market' as const : 'selected_books' as const,
  };
  const games = (await input.loadGames(input.dateEt)).slice(0, PROPS_ARCHIVE_MAX_GAMES_PER_QUERY);
  const unavailableGames: HistoricalUnavailableGame[] = [];
  const servers: { game: HistoricalDateGame; serve: GameServe; total: number }[] = [];

  // Count pass, a few games at a time. Results keep tip-off order.
  const counted = await mapBounded(games, COUNT_CONCURRENCY, async (game) => {
    const population = await selectHistoricalPopulation(input.store, game.gameId);
    let serve: GameServe | null = null;
    if (population === 'finalized') {
      serve = (g, offset, limit) => serveFinalizedHistorical({ ...input, gameId: g.gameId, offset, limit });
    } else if (population === 'restoration') {
      serve = (g, offset, limit) => serveHistoricalRestoration({ ...input, gameId: g.gameId, offset, limit, restorationStore: input.store });
    } else {
      const reason: HistoricalUnavailableGame['reason'] = population === 'missing' ? 'missing' : population === 'denied' ? 'denied' : population === 'conflict' ? 'conflict' : 'corrupt';
      return { game, serve: null, total: 0, unavailable: [{ gameId: game.gameId, reason }] };
    }
    const result = await serve(game, 0, 0);
    const unavailable = (result.unavailableGames ?? []).map((gone) => ({ gameId: gone.gameId, reason: gone.reason as HistoricalUnavailableGame['reason'] }));
    return { game, serve, total: result.totalMatching, unavailable };
  });
  for (const item of counted) {
    unavailableGames.push(...item.unavailable);
    if (item.serve && item.total > 0) servers.push({ game: item.game, serve: item.serve, total: item.total });
  }

  const offset = Math.max(input.offset, 0);
  const end = offset + Math.max(input.limit, 0);
  const rows: PropsExplorerRow[] = [];
  let start = 0;
  for (const item of servers) {
    const from = Math.max(offset - start, 0);
    const to = Math.min(end - start, item.total);
    if (to > from) {
      const page = await item.serve(item.game, from, to - from);
      for (const row of page.rows) {
        rows.push({ ...row, awayTeamAbbr: row.awayTeamAbbr ?? item.game.awayAbbr, homeTeamAbbr: row.homeTeamAbbr ?? item.game.homeAbbr });
      }
    }
    start += item.total;
    if (start >= end) break;
  }
  const totalMatching = servers.reduce((sum, item) => sum + item.total, 0);
  return {
    ...base,
    rows,
    totalMatching,
    ...(unavailableGames.length > 0 ? { unavailableGames } : {}),
  };
}
