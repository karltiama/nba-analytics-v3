import { query } from '@/lib/db';
import { noVigProbability } from '@/lib/betting/market-probability';
import { isActivePaperBetAllowed, LATEST_OBSERVED_LINE_LABEL, STALE_OBSERVED_LINE_LABEL } from '@/lib/betting/props-market-context';
import { enrichCurrentBoardRows } from '@/lib/betting/props-explorer-current-board-enrichment';
import { classifyCurrentMovement, computeMovement, type CurrentMovementAvailability, type MovementObservation, type PropsExplorerMovement } from '@/lib/betting/props-explorer-movement';
import type { HistoricalUnavailableGame } from '@/lib/betting/props-explorer-historical-closing';
import { priceScopeForBooks, type GetPlayerPropsForExplorerInput, type PropsExplorerBestPrice, type PropsExplorerRow, type SelectedExplorerGame } from '@/lib/betting/props-explorer-serving';
import {
  defaultCurrentBoardStore,
  readCurrentBoard,
  type CurrentBoardResponse,
  type CurrentBoardRow,
  type CurrentBoardStore,
} from '@/lib/props/s3-current-board/read';

export const CURRENT_BOARD_UNAVAILABLE_LABEL = 'Unavailable';
export const S3_CURRENT_PROPS_SOURCE = 's3.player_prop_current' as const;

const GAMES_SQL = `
SELECT g.game_id::text AS game_id,
       g.start_time,
       t_away.abbreviation AS away_abbr,
       t_home.abbreviation AS home_abbr
  FROM analytics.games g
  LEFT JOIN analytics.teams t_away ON t_away.team_id = g.away_team_id
  LEFT JOIN analytics.teams t_home ON t_home.team_id = g.home_team_id
 WHERE g.start_time >= ($1::timestamp AT TIME ZONE 'America/New_York')
   AND g.start_time < (($1::timestamp + interval '1 day') AT TIME ZONE 'America/New_York')
`;

const PLAYERS_SQL = `
SELECT player_id::text AS player_id, full_name
  FROM analytics.players
 WHERE player_id::text = ANY($1::text[])
`;

type GameIdentity = {
  gameId: string;
  startTime: string | null;
  awayAbbr: string | null;
  homeAbbr: string | null;
};

type ListedRow = {
  game: GameIdentity;
  board: Extract<CurrentBoardResponse, { available: true }>;
  row: CurrentBoardRow;
  playerName: string | null;
};

function text(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function decimalFromAmerican(american: number | null): number | null {
  if (american == null || american === 0) return null;
  return american < 0 ? 1 + 100 / Math.abs(american) : 1 + american / 100;
}

function selectedBooks(input: GetPlayerPropsForExplorerInput): string[] {
  return (input.sportsbook ?? '').split(',').map((book) => book.trim().toLowerCase()).filter(Boolean);
}

function sameQuote(left: ListedRow, right: ListedRow): boolean {
  return left.game.gameId === right.game.gameId
    && left.row.playerId === right.row.playerId
    && left.row.propType === right.row.propType
    && left.row.marketType.toLowerCase() === right.row.marketType.toLowerCase()
    && left.row.side.toLowerCase() === right.row.side.toLowerCase()
    && left.row.line === right.row.line;
}

function movementFor(entry: ListedRow): { movement: PropsExplorerMovement | null; movementAvailability: CurrentMovementAvailability } {
  if (entry.row.marketType.toLowerCase() !== 'over_under') {
    return { movement: null, movementAvailability: 'insufficient' };
  }
  const previous = entry.board.previous;
  if (!previous) return { movement: null, movementAvailability: 'unavailable' };
  const sameMarket = (row: CurrentBoardRow) =>
    row.playerId === entry.row.playerId
    && row.sportsbook === entry.row.sportsbook
    && row.propType === entry.row.propType
    && row.marketType.toLowerCase() === 'over_under';
  const history: MovementObservation[] = [
    ...previous.rows.filter(sameMarket).map((row) => ({
      side: row.side,
      lineValue: row.line,
      oddsAmerican: row.oddsAmerican,
      oddsDecimal: null,
      observedAt: previous.observedAt,
    })),
    ...entry.board.rows.filter(sameMarket).map((row) => ({
      side: row.side,
      lineValue: row.line,
      oddsAmerican: row.oddsAmerican,
      oddsDecimal: null,
      observedAt: entry.board.observedAt,
    })),
  ];
  return classifyCurrentMovement(computeMovement({
    side: entry.row.side,
    lineValue: entry.row.line,
    oddsAmerican: entry.row.oddsAmerican,
    oddsDecimal: null,
  }, history));
}

/** Same game, player, prop, market, and line; any side and book. */
function lineKey(entry: ListedRow): string {
  return [
    entry.game.gameId,
    entry.row.playerId,
    entry.row.propType,
    entry.row.marketType.toLowerCase(),
    entry.row.line ?? '',
  ].join('\u0000');
}

/**
 * Groups the slate by line so per-row comparisons scan a handful of quotes instead of the
 * whole slate (~90k rows on a full night).
 */
function indexByLine(universe: readonly ListedRow[]): Map<string, ListedRow[]> {
  const index = new Map<string, ListedRow[]>();
  for (const entry of universe) {
    const key = lineKey(entry);
    const group = index.get(key);
    if (group) group.push(entry);
    else index.set(key, [entry]);
  }
  return index;
}

function comparisonRows(universe: readonly ListedRow[], entry: ListedRow, books: readonly string[]): ListedRow[] {
  return universe.filter((other) =>
    sameQuote(entry, other)
    && other.row.oddsAmerican != null
    && (books.length <= 1 || books.includes(other.row.sportsbook.trim().toLowerCase()))
  );
}

function oppositeImplied(universe: readonly ListedRow[], entry: ListedRow): number | null {
  const opposite = universe.find((other) =>
    other.game.gameId === entry.game.gameId
    && other.row.playerId === entry.row.playerId
    && other.row.sportsbook.trim().toLowerCase() === entry.row.sportsbook.trim().toLowerCase()
    && other.row.propType === entry.row.propType
    && other.row.marketType.toLowerCase() === entry.row.marketType.toLowerCase()
    && other.row.line === entry.row.line
    && other.row.side.toLowerCase() !== entry.row.side.toLowerCase()
  );
  if (!opposite || opposite.row.impliedProbability == null) return null;
  return opposite.row.impliedProbability;
}

function matches(input: GetPlayerPropsForExplorerInput, row: ListedRow): boolean {
  const marketType = (input.marketType || 'over_under').trim().toLowerCase();
  if (marketType !== 'all' && row.row.marketType.toLowerCase() !== marketType) return false;
  const side = (input.side || 'all').toLowerCase();
  if (side !== 'all' && row.row.side.toLowerCase() !== side) return false;
  const propType = (input.propType ?? '').trim().toLowerCase();
  if (propType) {
    const pattern = propType.endsWith('%') ? propType.slice(0, -1) : propType;
    if (!row.row.propType.toLowerCase().startsWith(pattern)) return false;
  }
  const books = (input.sportsbook ?? '').split(',').map((book) => book.trim().toLowerCase()).filter(Boolean);
  if (books.length > 0 && !books.includes(row.row.sportsbook.trim().toLowerCase())) return false;
  const playerName = (input.playerName ?? '').trim().toLowerCase();
  if (playerName && !(row.playerName ?? '').toLowerCase().includes(playerName)) return false;
  return true;
}

export async function serveLivePropsFromCurrentBoard(input: GetPlayerPropsForExplorerInput & {
  now: Date;
  selectedGame: SelectedExplorerGame | null;
  gameStart: string | Date | null;
}): Promise<{
  rows: PropsExplorerRow[];
  totalMatching: number;
  marketContext: 'live';
  sourceTable: typeof S3_CURRENT_PROPS_SOURCE;
  lineLabel: string;
  dateEt: string;
  evSelectedTrack: string;
  calibrationVersion: string | null;
  evFetchCap: null;
  sort: string;
  selectedGame: SelectedExplorerGame | null;
  priceScope: 'selected_books' | 'market';
  unavailableGames?: HistoricalUnavailableGame[];
}> {
  const store: CurrentBoardStore = input.store ?? defaultCurrentBoardStore();
  const gameId = (input.gameId ?? '').trim();
  let games: GameIdentity[] = [];
  if (gameId) {
    games = [{
      gameId,
      startTime: input.gameStart == null ? null : input.gameStart instanceof Date ? input.gameStart.toISOString() : String(input.gameStart),
      awayAbbr: input.selectedGame?.awayAbbr ?? null,
      homeAbbr: input.selectedGame?.homeAbbr ?? null,
    }];
  } else {
    const found = await query<{ game_id: string; start_time: string | Date | null; away_abbr: string | null; home_abbr: string | null }>(GAMES_SQL, [input.dateEt]);
    games = (Array.isArray(found) ? found : []).map((game) => ({
      gameId: String(game.game_id),
      startTime: game.start_time == null ? null : game.start_time instanceof Date ? game.start_time.toISOString() : String(game.start_time),
      awayAbbr: text(game.away_abbr),
      homeAbbr: text(game.home_abbr),
    }));
  }

  const boards: Array<{ game: GameIdentity; board: Extract<CurrentBoardResponse, { available: true }> }> = [];
  const unavailableGames: HistoricalUnavailableGame[] = [];
  // Each game is an independent chain of S3 reads. Reading them together keeps the request
  // near one game's latency instead of the sum over the slate. Results keep slate order.
  const now = input.now.toISOString();
  const reads = await Promise.all(games.map((game) => readCurrentBoard({
    store,
    gameId: game.gameId,
    now,
    includeStale: true,
    includePrevious: true,
  })));
  games.forEach((game, index) => {
    const board = reads[index];
    if (board.available) boards.push({ game, board });
    else unavailableGames.push({ gameId: game.gameId, reason: board.reason });
  });
  const playerIds = [...new Set(boards.flatMap((item) => item.board.rows.map((row) => row.playerId)))];
  const names = new Map<string, string | null>();
  if (playerIds.length > 0) {
    try {
      const players = await query<{ player_id: string; full_name: string | null }>(PLAYERS_SQL, [playerIds]);
      for (const player of Array.isArray(players) ? players : []) names.set(String(player.player_id), player.full_name ?? null);
    } catch {
      // A restricted player read leaves names empty. The published board still serves.
    }
  }

  const universe: ListedRow[] = [];
  for (const item of boards) {
    for (const row of item.board.rows) {
      universe.push({ game: item.game, board: item.board, row, playerName: names.get(row.playerId) ?? null });
    }
  }
  const listed = universe.filter((entry) => matches(input, entry));

  const sortRaw = (input.sort || 'snapshot_at').toLowerCase();
  const sort = sortRaw === 'edge' ? 'snapshot_at' : sortRaw;
  const direction = input.dirAsc ? 1 : -1;
  const observedMs = new Map(boards.map((item) => [item.board, Date.parse(item.board.observedAt)]));
  listed.sort((left, right) => {
    if (sort === 'odds_american') return direction * ((left.row.oddsAmerican ?? 0) - (right.row.oddsAmerican ?? 0));
    return direction * ((observedMs.get(left.board) ?? NaN) - (observedMs.get(right.board) ?? NaN));
  });

  const books = selectedBooks(input);
  const priceScope = priceScopeForBooks(books);
  const totalMatching = listed.length;
  const page = listed.slice(input.offset, input.offset + input.limit);
  const byLine = indexByLine(universe);
  const rows: PropsExplorerRow[] = page.map((entry) => {
    const lineGroup = byLine.get(lineKey(entry)) ?? [];
    const sameLine = comparisonRows(lineGroup, entry, books);
    const distinctBooks = new Set(sameLine.map((other) => other.row.sportsbook.trim().toLowerCase()));
    const best = sameLine.slice().sort((a, b) => (decimalFromAmerican(b.row.oddsAmerican) ?? 0) - (decimalFromAmerican(a.row.oddsAmerican) ?? 0))[0];
    const decimals = sameLine.map((item) => decimalFromAmerican(item.row.oddsAmerican)).filter((value): value is number => value != null);
    const average = decimals.length > 0 ? decimals.reduce((sum, value) => sum + value, 0) / decimals.length : null;
    const ownDecimal = entry.row.oddsDecimal ?? decimalFromAmerican(entry.row.oddsAmerican);
    const bestDecimal = best ? decimalFromAmerican(best.row.oddsAmerican) : null;
    const bestPrice: PropsExplorerBestPrice | null = bestDecimal == null || bestDecimal <= 1 || sameLine.length < 1
      ? null
      : {
          oddsAmerican: best?.row.oddsAmerican ?? null,
          oddsDecimal: bestDecimal,
          sportsbook: best?.row.sportsbook ?? null,
          bookCount: distinctBooks.size,
          isBest: ownDecimal != null && ownDecimal >= bestDecimal - 1e-9,
          vsAverage: distinctBooks.size >= 2 && ownDecimal != null && average != null && average > 0 ? ownDecimal / average - 1 : null,
          marketWide: priceScope === 'market',
        };
    const offerP = entry.row.impliedProbability ?? null;
    const oppositeP = oppositeImplied(lineGroup, entry);
    const movement = movementFor(entry);
    return {
      gameId: entry.game.gameId,
      playerId: Number(entry.row.playerId),
      playerName: entry.playerName,
      sportsbook: entry.row.sportsbook,
      propType: entry.row.propType,
      marketType: entry.row.marketType,
      side: entry.row.side,
      lineValue: entry.row.line,
      oddsAmerican: entry.row.oddsAmerican,
      oddsDecimal: ownDecimal,
      impliedProbability: offerP,
      fairProbability: entry.row.marketType.toLowerCase() === 'over_under'
        ? noVigProbability(offerP, oppositeP)
        : null,
      bestPrice,
      arb: null,
      movement: movement.movement,
      movementAvailability: movement.movementAvailability,
      snapshotAt: entry.board.observedAt,
      marketContext: 'live',
      lineLabel: entry.board.freshness === 'stale' ? STALE_OBSERVED_LINE_LABEL : LATEST_OBSERVED_LINE_LABEL,
      paperBetAllowed: entry.board.freshness === 'fresh'
        && isActivePaperBetAllowed({ gameStartTime: entry.game.startTime, now: input.now }),
      sourceTable: S3_CURRENT_PROPS_SOURCE,
      nbaPlayerId: null,
      awayTeamAbbr: entry.game.awayAbbr,
      homeTeamAbbr: entry.game.homeAbbr,
      modelProbability: null,
      ev: null,
      projection: null,
      confidenceTier: null,
      evTrackA: null,
      evTrackB: null,
    };
  });

  // Optional model enrichment: markets stay S3; stats reuse getPlayerPropModelInputs.
  // Disabled unless CURRENT_BOARD_MODEL_ENRICHMENT=enabled (egress gate).
  let enrichedRows = rows;
  let evSelectedTrack: string = 's3';
  let calibrationVersion: string | null = null;
  try {
    const enriched = await enrichCurrentBoardRows({ rows, now: input.now });
    enrichedRows = enriched.rows;
    evSelectedTrack = enriched.evSelectedTrack;
    calibrationVersion = enriched.calibrationVersion;
  } catch {
    // Preserve market rows when optional enrichment fails.
  }

  const available = boards.length > 0;
  const onlyStale = available && boards.every((item) => item.board.freshness === 'stale');
  return {
    rows: enrichedRows,
    totalMatching,
    marketContext: 'live',
    sourceTable: S3_CURRENT_PROPS_SOURCE,
    lineLabel: !available
      ? CURRENT_BOARD_UNAVAILABLE_LABEL
      : onlyStale
        ? STALE_OBSERVED_LINE_LABEL
        : LATEST_OBSERVED_LINE_LABEL,
    dateEt: input.dateEt,
    evSelectedTrack,
    calibrationVersion,
    evFetchCap: null,
    sort,
    selectedGame: input.selectedGame,
    priceScope,
    ...(unavailableGames.length > 0 ? { unavailableGames } : {}),
  };
}
