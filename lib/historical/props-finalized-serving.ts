/**
 * Application read of a finalized research artifact and its observation archive.
 * This is the existing research and observation contracts. It does not read the three historical tables.
 */
import { resolveEvTrack } from '@/lib/betting/ev-selection-policy';
import type { PropsExplorerRow } from '@/lib/betting/props-explorer-serving';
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
  priceScope: 'market';
  unavailableGames?: { gameId: string; reason: 'missing' | 'invalid_game' | 'incomplete' }[];
}> {
  const gameId = (input.gameId ?? '').trim();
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
    priceScope: 'market' as const,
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
  const filtered = closings.filter((row) => {
    if (marketType !== 'all' && (row.marketType ?? '').toLowerCase() !== marketType) return false;
    if (side !== 'all' && row.side.toLowerCase() !== side) return false;
    if (propType && row.propType.toLowerCase() !== propType) return false;
    if (playerName && !(row.playerName ?? '').toLowerCase().includes(playerName)) return false;
    if (books.length > 0 && !books.includes(row.sportsbook.trim().toLowerCase())) return false;
    return true;
  });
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
  const rows = page.map((row): PropsExplorerRow => {
    const lineValue = num(row.lineValue);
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
      fairProbability: null,
      bestPrice: null,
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
