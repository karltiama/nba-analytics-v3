/**
 * Application read of a finalized research artifact and its observation archive.
 * This is the existing research and observation contracts. It does not read the three historical tables.
 */
import { resolveEvTrack } from '@/lib/betting/ev-selection-policy';
import { noVigProbability } from '@/lib/betting/market-probability';
import type { PropsExplorerBestPrice, PropsExplorerRow } from '@/lib/betting/props-explorer-serving';
import { PropsArchiveError, type PropsObjectStore, readPublishedGame } from '@/lib/historical/props-observation-archive';
import { movementFor } from '@/lib/historical/props-observation';
import { readResearchArtifact } from '@/lib/historical/props-research-archive';
import type { ResearchLine } from '@/lib/historical/props-research';

export const FINALIZED_PROPS_SOURCE = 's3.props_research' as const;

function num(value: string | number | null): number | null {
  if (value == null) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function lineKey(row: ResearchLine, side: string): string {
  return [row.playerId, row.propType.toLowerCase(), (row.marketType ?? '').toLowerCase(), side.toLowerCase(), row.lineValue].join('|');
}

/**
 * Best price and vs-average across books quoting the same player, prop, side and line,
 * over every row that passed the filters (not just the page). Mirrors the restoration product.
 */
function bestPricesFor(rows: ResearchLine[]): Map<string, { best: ResearchLine; avg: number; books: number; count: number }> {
  const groups = new Map<string, ResearchLine[]>();
  for (const row of rows) {
    if (num(row.oddsDecimal) == null) continue;
    const key = lineKey(row, row.side);
    const list = groups.get(key) ?? [];
    list.push(row);
    groups.set(key, list);
  }
  const out = new Map<string, { best: ResearchLine; avg: number; books: number; count: number }>();
  for (const [key, group] of groups) {
    const avg = group.reduce((sum, row) => sum + (num(row.oddsDecimal) ?? 0), 0) / group.length;
    const best = [...group].sort((a, b) => (num(b.oddsDecimal) ?? 0) - (num(a.oddsDecimal) ?? 0) || a.sportsbook.localeCompare(b.sportsbook))[0]!;
    out.set(key, { best, avg, books: new Set(group.map((row) => row.sportsbook.toLowerCase())).size, count: group.length });
  }
  return out;
}

export async function serveFinalizedHistorical(input: {
  dateEt: string;
  gameId?: string;
  sportsbook?: string;
  propType?: string;
  marketType?: string;
  side?: string;
  playerName?: string;
  limit: number;
  offset: number;
  store: PropsObjectStore;
  /**
   * Fills player names the provider omitted (BDL props carry ids, not names).
   * Runs before the player filter so name search works. Absent in tests.
   */
  playerNames?: (playerIds: string[]) => Promise<Map<string, string>>;
}): Promise<{
  rows: PropsExplorerRow[];
  totalMatching: number;
  marketContext: 'historical';
  sourceTable: typeof FINALIZED_PROPS_SOURCE;
  lineLabel: string;
  dateEt: string;
  evSelectedTrack: string;
  calibrationVersion: null;
  evFetchCap: null;
  sort: string;
  selectedGame: { gameId: string; awayAbbr: null; homeAbbr: null; found: boolean } | null;
  priceScope: 'market' | 'selected_books';
  unavailableGames?: { gameId: string; reason: 'missing' | 'invalid_game' | 'incomplete' }[];
}> {
  const gameId = (input.gameId ?? '').trim();
  const scopeBooks = (input.sportsbook ?? '').split(',').map((book) => book.trim()).filter(Boolean);
  const base = {
    rows: [] as PropsExplorerRow[],
    totalMatching: 0,
    marketContext: 'historical' as const,
    sourceTable: FINALIZED_PROPS_SOURCE,
    lineLabel: 'Historical closing line',
    dateEt: input.dateEt,
    evSelectedTrack: resolveEvTrack(),
    calibrationVersion: null,
    evFetchCap: null,
    sort: 'snapshot_at',
    // Same rule as priceScopeForBooks: one book is compared with the whole market.
    priceScope: scopeBooks.length === 1 ? 'market' as const : 'selected_books' as const,
  };
  if (!/^[0-9]+$/.test(gameId)) {
    return { ...base, selectedGame: null, unavailableGames: [{ gameId, reason: 'invalid_game' }] };
  }
  let closings: ResearchLine[] = [];
  try {
    closings = (await readResearchArtifact(input.store, gameId)).artifact.closing;
  } catch (err) {
    const reason = err instanceof PropsArchiveError && err.code === 'missing' ? 'missing' : 'incomplete';
    return { ...base, selectedGame: { gameId, awayAbbr: null, homeAbbr: null, found: false }, unavailableGames: [{ gameId, reason }] };
  }
  if (input.playerNames) {
    const unnamed = [...new Set(closings.filter((row) => !row.playerName?.trim()).map((row) => String(row.playerId)))];
    if (unnamed.length > 0) {
      let names = new Map<string, string>();
      try {
        names = await input.playerNames(unnamed);
      } catch {
        // Names are cosmetic. The closing lines still serve.
      }
      if (names.size > 0) {
        closings = closings.map((row) => row.playerName?.trim() ? row : { ...row, playerName: names.get(String(row.playerId)) ?? row.playerName });
      }
    }
  }
  const books = (input.sportsbook ?? '').split(',').map((book) => book.trim().toLowerCase()).filter(Boolean);
  const propType = (input.propType ?? '').trim().toLowerCase();
  const side = (input.side ?? 'all').toLowerCase();
  const marketType = (input.marketType ?? 'over_under').toLowerCase();
  const playerName = (input.playerName ?? '').trim().toLowerCase();
  const marketRows = closings.filter((row) => {
    if (marketType !== 'all' && (row.marketType ?? '').toLowerCase() !== marketType) return false;
    if (side !== 'all' && row.side.toLowerCase() !== side) return false;
    if (propType && row.propType.toLowerCase() !== propType) return false;
    if (playerName && !(row.playerName ?? '').toLowerCase().includes(playerName)) return false;
    return true;
  });
  const filtered = books.length > 0 ? marketRows.filter((row) => books.includes(row.sportsbook.trim().toLowerCase())) : marketRows;
  const page = filtered.slice(Math.max(input.offset, 0), Math.max(input.offset, 0) + Math.max(input.limit, 0));
  // The observation archive is ~18 MB unzipped for a full game. Only read it when rows need movement.
  let observations: Awaited<ReturnType<typeof readPublishedGame>>['rows'] = [];
  let observationsAvailable = true;
  if (page.length > 0) {
    try {
      observations = (await readPublishedGame(input.store, Number(gameId))).rows;
    } catch (err) {
      if (!(err instanceof PropsArchiveError) || err.code !== 'missing') throw err;
      observationsAvailable = false;
    }
  }
  const marketWide = books.length <= 1;
  // One book (or none) is compared with every book; 2+ books only with each other.
  const prices = page.length > 0 ? bestPricesFor(marketWide ? marketRows : filtered) : new Map();
  // Fair probability pairs a row with the same book's opposite side at the same line.
  const opposite = new Map<string, ResearchLine>();
  if (page.length > 0) {
    for (const row of closings) {
      if ((row.marketType ?? '').toLowerCase() !== 'over_under') continue;
      opposite.set(`${row.sportsbook.toLowerCase()}|${lineKey(row, row.side)}`, row);
    }
  }
  const rows = page.map((row): PropsExplorerRow => {
    const lineValue = num(row.lineValue);
    const oddsDecimal = num(row.oddsDecimal);
    const group = prices.get(lineKey(row, row.side));
    const bestDecimal = group ? num(group.best.oddsDecimal) : null;
    const bestPrice: PropsExplorerBestPrice | null = group && oddsDecimal != null && bestDecimal != null
      ? {
          oddsAmerican: group.best.oddsAmerican,
          oddsDecimal: bestDecimal,
          sportsbook: group.best.sportsbook,
          bookCount: group.books,
          isBest: oddsDecimal === bestDecimal,
          vsAverage: group.count >= 2 && group.avg > 0 ? oddsDecimal / group.avg - 1 : null,
          marketWide,
        }
      : null;
    const otherSide = row.side.toLowerCase() === 'over' ? 'under' : row.side.toLowerCase() === 'under' ? 'over' : null;
    const pair = otherSide && (row.marketType ?? '').toLowerCase() === 'over_under'
      ? opposite.get(`${row.sportsbook.toLowerCase()}|${lineKey(row, otherSide)}`)
      : undefined;
    const fairProbability = pair ? noVigProbability(num(row.impliedProbability), num(pair.impliedProbability)) : null;
    const movement = observationsAvailable
      ? movementFor(observations, {
          gameId: Number(gameId),
          playerId: Number(row.playerId),
          sportsbook: row.sportsbook,
          propType: row.propType,
          side: row.side,
          lineValue,
          oddsAmerican: row.oddsAmerican,
          oddsDecimal: num(row.oddsDecimal),
        })
      : null;
    return {
      gameId: row.gameId,
      playerId: Number(row.playerId),
      playerName: row.playerName,
      sportsbook: row.sportsbook,
      propType: row.propType,
      marketType: row.marketType,
      side: row.side,
      lineValue,
      oddsAmerican: row.oddsAmerican,
      oddsDecimal: num(row.oddsDecimal),
      impliedProbability: num(row.impliedProbability),
      fairProbability,
      bestPrice,
      arb: null,
      movement,
      movementAvailability: !observationsAvailable ? 'unavailable' : movement ? 'calculated' : 'empty',
      snapshotAt: row.at,
      marketContext: 'historical',
      lineLabel: 'Historical closing line',
      paperBetAllowed: false,
      sourceTable: FINALIZED_PROPS_SOURCE,
      nbaPlayerId: null,
      awayTeamAbbr: null,
      homeTeamAbbr: null,
    };
  });
  return {
    ...base,
    rows,
    totalMatching: filtered.length,
    selectedGame: { gameId, awayAbbr: null, homeAbbr: null, found: true },
  };
}
