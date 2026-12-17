/**
 * Product reads of props-source-restoration.v1.
 * PostgreSQL stays the default. This module opens an object store only for the
 * isolated restoration mode, and it does not query the historical detail tables.
 */
import { S3Client } from '@aws-sdk/client-s3';
import { resolveEvTrack } from '@/lib/betting/ev-selection-policy';
import { computeMovement, type MovementObservation } from '@/lib/betting/props-explorer-movement';
import { noVigProbability } from '@/lib/betting/market-probability';
import type { PropsExplorerBestPrice, PropsExplorerRow } from '@/lib/betting/props-explorer-serving';
import { assertIsolatedPropsBucket, s3PropsObjectStore, type PropsObjectStore } from '@/lib/historical/props-observation-archive';
import {
  PROPS_ARCHIVE_MAX_COMPRESSED_BYTES,
  PROPS_ARCHIVE_MAX_POINTER_BYTES,
} from '@/lib/historical/props-observation';
import {
  CLOSING_COLUMNS,
  SNAPSHOT_COLUMNS,
  decodeRestoration,
  type RestorationCell,
  type SourceRestorationArtifact,
} from '@/lib/historical/props-source-restoration';
import { restorationObjectKey, restorationPointerKey, type RestorationPointer } from '@/lib/historical/props-source-archive';
import { historicalPropsSource } from '@/lib/props/s3-closing/source';
import { PropsArchiveError } from '@/lib/historical/props-observation-archive';
import {
  PRODUCTION_READER_CACHE_MAX_BYTES,
  PRODUCTION_READER_CACHE_MAX_OBJECTS,
  productionHistoricalEnabled,
  productionHistoricalStore,
  productionRestorationEnabled,
  productionRestorationStore,
} from '@/lib/historical/props-production-reader';
import { scorePreservedClosings, type PlayerOutcomeFixture } from '@/lib/historical/props-restoration-eval';
import { QUICK_BUILD_PRICE_NOTICE, type QuickBuildEmptyReason } from '@/lib/quick-builds/types';
import type { QuickBuildApiBody } from '@/lib/quick-builds/research-snapshot';

export const RESTORATION_PROPS_SOURCE = 's3.props_source_restoration' as const;
export const RESTORATION_BACKUP_ID = 'cc-pg-logical-20261114T191459Z';
export const RECONCILED_CANARY_GAME_ID = '21717922';
const ISOLATED_ENDPOINT = 'http://127.0.0.1:9000';
const ISOLATED_BUCKET = 'court-context-storage-it';

export type RestorationOrigin = 'backup_derived_observation' | 'preserved_research' | 'unknown_source_coverage';

export type RestorationProvenance = {
  backupId: typeof RESTORATION_BACKUP_ID;
  origin: RestorationOrigin;
  sourceCoverage: 'unavailable';
  sampleComplete: false;
  reconciledAgainstCurrentProduction: boolean;
  ambiguousDecisionClocks: number;
};

type CacheEntry = { artifact: SourceRestorationArtifact; bytes: number };

const artifactCache = new Map<string, CacheEntry>();
const artifactInflight = new Map<string, Promise<SourceRestorationArtifact>>();
let cacheBytes = 0;

export function restorationCacheSize(): number {
  return artifactCache.size;
}

export function clearRestorationCache(): void {
  artifactCache.clear();
  artifactInflight.clear();
  cacheBytes = 0;
}

function rememberArtifact(checksum: string, artifact: SourceRestorationArtifact, bytes: number): void {
  if (artifactCache.has(checksum)) return;
  artifactCache.set(checksum, { artifact, bytes });
  cacheBytes += bytes;
  while (artifactCache.size > PRODUCTION_READER_CACHE_MAX_OBJECTS || cacheBytes > PRODUCTION_READER_CACHE_MAX_BYTES) {
    const oldest = artifactCache.keys().next().value;
    if (!oldest) break;
    cacheBytes -= artifactCache.get(oldest)?.bytes ?? 0;
    artifactCache.delete(oldest);
    if (artifactCache.size === 0) break;
  }
}

function historicalObjectMode(env: NodeJS.ProcessEnv): boolean {
  const source = historicalPropsSource(env);
  return source === 'restoration' || source === 's3_historical' || source === 's3_finalized';
}

export function configuredRestorationStore(env: NodeJS.ProcessEnv = process.env): PropsObjectStore | null {
  if (!historicalObjectMode(env)) return null;
  if (env.HISTORICAL_RESTORATION_TARGET === 'production') {
    if (historicalPropsSource(env) === 's3_historical') {
      if (!productionHistoricalEnabled(env)) return null;
      return productionHistoricalStore(env);
    }
    if (!productionRestorationEnabled(env)) return null;
    return productionRestorationStore(env);
  }
  return websiteRestorationStore(env);
}

export function assertIsolatedRestorationEnv(env: NodeJS.ProcessEnv = process.env): { endpoint: string; bucket: string } {
  const endpoint = env.HISTORICAL_RESTORATION_ENDPOINT ?? '';
  const bucket = env.HISTORICAL_RESTORATION_BUCKET ?? '';
  if (endpoint !== ISOLATED_ENDPOINT || bucket !== ISOLATED_BUCKET) {
    throw new Error('restoration reads require the isolated loopback store');
  }
  assertIsolatedPropsBucket(bucket);
  return { endpoint, bucket };
}

export function websiteRestorationStore(env: NodeJS.ProcessEnv = process.env): PropsObjectStore | null {
  if (!historicalObjectMode(env)) return null;
  const isolated = assertIsolatedRestorationEnv(env);
  const accessKeyId = env.HISTORICAL_RESTORATION_ACCESS_KEY_ID ?? '';
  const secretAccessKey = env.HISTORICAL_RESTORATION_SECRET_ACCESS_KEY ?? '';
  if (!accessKeyId || !secretAccessKey) throw new Error('restoration reads require the isolated loopback store');
  const client = new S3Client({
    region: 'us-east-1',
    endpoint: isolated.endpoint,
    forcePathStyle: true,
    credentials: { accessKeyId, secretAccessKey },
  });
  return s3PropsObjectStore(client, isolated.bucket);
}

function cell(row: RestorationCell[], columns: readonly string[], name: string): string | null {
  const index = columns.indexOf(name);
  if (index < 0) return null;
  return row[index] ?? null;
}

function num(value: string | null): number | null {
  if (value == null) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export type RestorationProvenanceState = 'absent' | 'valid' | 'corrupt' | 'unavailable';

export type LoadedRestoration = {
  artifact: SourceRestorationArtifact;
  pointer: RestorationPointer;
  objectRequests: number;
  pointerRequests: number;
  provenanceState: RestorationProvenanceState;
  elapsedMs: number;
};

function provenanceKey(gameId: string): string {
  return `historical-props/schema=props-source-restoration.v1/game=${gameId}/provenance.json`;
}

function classifyProvenance(body: Buffer | null, pointer: RestorationPointer, artifact: SourceRestorationArtifact): RestorationProvenanceState {
  if (!body) return 'absent';
  try {
    const parsed = JSON.parse(body.toString('utf8')) as {
      gameId?: string;
      objectSha256?: string;
      checksum?: string;
      sourceCoverage?: string;
      productionReconciliation?: string;
      snapshotCount?: number;
      closingCount?: number;
      firstSeenCount?: number;
    };
    const agrees = parsed.gameId === pointer.gameId
      && parsed.objectSha256 === pointer.objectSha256
      && parsed.checksum === pointer.checksum
      && parsed.sourceCoverage === 'unavailable'
      && parsed.productionReconciliation === 'not performed'
      && parsed.snapshotCount === artifact.snapshots.rowCount
      && parsed.closingCount === artifact.closing.rowCount
      && parsed.firstSeenCount === artifact.firstSeen.rowCount;
    return agrees ? 'valid' : 'corrupt';
  } catch {
    return 'corrupt';
  }
}

export async function loadRestorationGame(
  store: PropsObjectStore,
  gameId: string
): Promise<LoadedRestoration | null> {
  const started = Date.now();
  const pointerObject = await store.get(restorationPointerKey(gameId), PROPS_ARCHIVE_MAX_POINTER_BYTES);
  if (!pointerObject) return null;
  let pointer: RestorationPointer;
  try {
    pointer = JSON.parse(pointerObject.body.toString('utf8')) as RestorationPointer;
  } catch {
    throw new PropsArchiveError('corrupt', 'restoration pointer is not json');
  }
  if (pointer.gameId !== gameId || pointer.schema !== 'props-source-restoration.v1') return null;
  let provenanceBody: Buffer | null = null;
  let provenanceDenied = false;
  try {
    const provenanceObject = await store.get(provenanceKey(gameId), PROPS_ARCHIVE_MAX_POINTER_BYTES);
    provenanceBody = provenanceObject?.body ?? null;
  } catch (err) {
    if (!(err instanceof PropsArchiveError) || err.code !== 'not_covered') throw err;
    provenanceDenied = true;
  }
  const cached = artifactCache.get(pointer.objectSha256);
  const finish = (artifact: SourceRestorationArtifact, objectRequests: number) => {
    const provenanceState = provenanceDenied ? 'unavailable' : classifyProvenance(provenanceBody, pointer, artifact);
    if (provenanceState === 'corrupt') throw new PropsArchiveError('corrupt', 'restoration provenance disagrees with the object');
    return { artifact, pointer, objectRequests, pointerRequests: 1, provenanceState, elapsedMs: Date.now() - started };
  };
  if (cached) return finish(cached.artifact, 0);
  let pending = artifactInflight.get(pointer.objectSha256);
  if (!pending) {
    pending = (async () => {
      const object = await store.get(restorationObjectKey(gameId, pointer.objectSha256), PROPS_ARCHIVE_MAX_COMPRESSED_BYTES);
      if (!object) throw new PropsArchiveError('missing', 'restoration object is absent');
      const artifact = await decodeRestoration(object.body, pointer.objectSha256);
      rememberArtifact(pointer.objectSha256, artifact, object.body.length);
      return artifact;
    })().finally(() => artifactInflight.delete(pointer.objectSha256));
    artifactInflight.set(pointer.objectSha256, pending);
  }
  try {
    return finish(await pending, 1);
  } catch (err) {
    if (err instanceof PropsArchiveError && err.code === 'missing') return null;
    throw err;
  }
}

export function provenanceFor(gameId: string, artifact: SourceRestorationArtifact): RestorationProvenance {
  const ambiguousDecisionClocks = artifact.closing.rows.filter((row) => cell(row, CLOSING_COLUMNS, 'decision_clock') == null).length;
  return {
    backupId: RESTORATION_BACKUP_ID,
    origin: 'preserved_research',
    sourceCoverage: 'unavailable',
    sampleComplete: false,
    reconciledAgainstCurrentProduction: gameId === RECONCILED_CANARY_GAME_ID,
    ambiguousDecisionClocks,
  };
}

export function snapshotIdentities(artifact: SourceRestorationArtifact): Array<{ id: string | null; fetchedAt: string | null }> {
  return artifact.snapshots.rows.map((row) => ({
    id: cell(row, SNAPSHOT_COLUMNS, 'id'),
    fetchedAt: cell(row, SNAPSHOT_COLUMNS, 'fetched_at'),
  }));
}

function decimalOf(oddsDecimal: string | null, oddsAmerican: string | null): number | null {
  const direct = num(oddsDecimal);
  if (direct != null) return direct;
  const american = num(oddsAmerican);
  if (american == null || american === 0) return null;
  return american < 0 ? 1 + 100 / Math.abs(american) : 1 + american / 100;
}

function matchesBook(sportsbook: string | null, selected: string[]): boolean {
  if (selected.length === 0) return true;
  return selected.includes((sportsbook ?? '').trim().toLowerCase());
}

type ClosingView = {
  row: RestorationCell[];
  gameId: string;
  playerId: string;
  playerName: string | null;
  sportsbook: string | null;
  propType: string | null;
  marketType: string | null;
  side: string | null;
  lineValue: string | null;
  oddsAmerican: number | null;
  oddsDecimal: number | null;
  implied: number | null;
  decisionAt: string;
  decisionClock: string | null;
};

function viewClosing(artifact: SourceRestorationArtifact): ClosingView[] {
  return artifact.closing.rows.map((row) => {
    const oddsAmerican = cell(row, CLOSING_COLUMNS, 'odds_american');
    const oddsDecimal = cell(row, CLOSING_COLUMNS, 'odds_decimal');
    return {
      row,
      gameId: cell(row, CLOSING_COLUMNS, 'game_id') ?? artifact.gameId,
      playerId: cell(row, CLOSING_COLUMNS, 'player_id') ?? '',
      playerName: cell(row, CLOSING_COLUMNS, 'player_name'),
      sportsbook: cell(row, CLOSING_COLUMNS, 'sportsbook'),
      propType: cell(row, CLOSING_COLUMNS, 'prop_type'),
      marketType: cell(row, CLOSING_COLUMNS, 'market_type'),
      side: cell(row, CLOSING_COLUMNS, 'side'),
      lineValue: cell(row, CLOSING_COLUMNS, 'line_value'),
      oddsAmerican: num(oddsAmerican),
      oddsDecimal: decimalOf(oddsDecimal, oddsAmerican),
      implied: num(cell(row, CLOSING_COLUMNS, 'implied_probability')),
      decisionAt: cell(row, CLOSING_COLUMNS, 'decision_at') ?? '',
      decisionClock: cell(row, CLOSING_COLUMNS, 'decision_clock'),
    };
  });
}

function movementHistory(artifact: SourceRestorationArtifact, view: ClosingView): MovementObservation[] {
  const book = (view.sportsbook ?? '').trim().toLowerCase();
  return artifact.snapshots.rows
    .filter((row) => {
      return String(cell(row, SNAPSHOT_COLUMNS, 'player_id')) === view.playerId
        && (cell(row, SNAPSHOT_COLUMNS, 'sportsbook') ?? '').trim().toLowerCase() === book
        && cell(row, SNAPSHOT_COLUMNS, 'prop_type') === view.propType
        && (cell(row, SNAPSHOT_COLUMNS, 'market_type') ?? '').toLowerCase() === 'over_under'
        && cell(row, SNAPSHOT_COLUMNS, 'line_value') != null;
    })
    .map((row) => ({
      side: cell(row, SNAPSHOT_COLUMNS, 'side'),
      lineValue: num(cell(row, SNAPSHOT_COLUMNS, 'line_value')),
      oddsAmerican: num(cell(row, SNAPSHOT_COLUMNS, 'odds_american')),
      oddsDecimal: num(cell(row, SNAPSHOT_COLUMNS, 'odds_decimal')),
      observedAt: cell(row, SNAPSHOT_COLUMNS, 'fetched_at') ?? '',
    }));
}

/**
 * Best price for each page row against every row in pool quoting the same player, prop,
 * side and line. With one book (or none) selected the pool is every book, so a single
 * book is still compared with the market; with 2+ books it is just those books.
 */
function bestPrices(pool: ClosingView[], page: ClosingView[], books: string[]): Map<ClosingView, PropsExplorerBestPrice> {
  const keyOf = (row: ClosingView) => [row.playerId, row.propType, row.side, row.lineValue, row.marketType].join('|');
  const wanted = new Set(page.map(keyOf));
  const groups = new Map<string, ClosingView[]>();
  for (const row of pool) {
    const key = keyOf(row);
    if (!wanted.has(key)) continue;
    const list = groups.get(key) ?? [];
    list.push(row);
    groups.set(key, list);
  }
  const out = new Map<ClosingView, PropsExplorerBestPrice>();
  for (const row of page) {
    const priced = (groups.get(keyOf(row)) ?? []).filter((item) => item.oddsDecimal != null);
    const avg = priced.length === 0 ? null : priced.reduce((sum, item) => sum + (item.oddsDecimal ?? 0), 0) / priced.length;
    const best = [...priced].sort((left, right) => (right.oddsDecimal ?? 0) - (left.oddsDecimal ?? 0) || String(left.sportsbook).localeCompare(String(right.sportsbook)))[0];
    if (row.oddsDecimal == null || best?.oddsDecimal == null || avg == null) continue;
    out.set(row, {
      oddsAmerican: best.oddsAmerican,
      oddsDecimal: best.oddsDecimal,
      sportsbook: best.sportsbook,
      bookCount: new Set(priced.map((item) => (item.sportsbook ?? '').toLowerCase())).size,
      isBest: row.oddsDecimal === best.oddsDecimal,
      vsAverage: priced.length >= 2 && avg > 0 ? row.oddsDecimal / avg - 1 : null,
      marketWide: books.length <= 1,
    });
  }
  return out;
}

export async function serveHistoricalRestoration(input: {
  dateEt: string;
  gameId?: string;
  playerName?: string;
  propType?: string;
  side?: string;
  sportsbook?: string;
  marketType?: string;
  sort?: string;
  dirAsc?: boolean;
  limit: number;
  offset: number;
  restorationStore?: PropsObjectStore | null;
  /** Fills names the restored rows lack, before the player filter. Absent in tests. */
  playerNames?: (playerIds: string[]) => Promise<Map<string, string>>;
}): Promise<{
  rows: PropsExplorerRow[];
  totalMatching: number;
  marketContext: 'historical';
  sourceTable: typeof RESTORATION_PROPS_SOURCE;
  lineLabel: string;
  dateEt: string;
  evSelectedTrack: string;
  calibrationVersion: string | null;
  evFetchCap: number | null;
  sort: string;
  selectedGame: { gameId: string; awayAbbr: null; homeAbbr: null; found: boolean } | null;
  priceScope: 'market' | 'selected_books';
  unavailableGames?: { gameId: string; reason: 'missing' | 'invalid_game' | 'unconfigured' | 'corrupt' | 'unavailable' }[];
  historicalProvenance?: RestorationProvenance;
  archiveRequests?: { pointer: number; object: number; elapsedMs: number; cacheHit: boolean };
}> {
  const gameId = (input.gameId ?? '').trim();
  const books = (input.sportsbook ?? '').split(',').map((book) => book.trim().toLowerCase()).filter(Boolean);
  const priceScope = books.length === 1 ? 'market' as const : 'selected_books' as const;
  const sort = (input.sort || 'snapshot_at').toLowerCase() === 'edge' ? 'snapshot_at' : (input.sort || 'snapshot_at').toLowerCase();
  const base = {
    rows: [] as PropsExplorerRow[],
    totalMatching: 0,
    marketContext: 'historical' as const,
    sourceTable: RESTORATION_PROPS_SOURCE,
    lineLabel: 'Historical closing line',
    dateEt: input.dateEt,
    evSelectedTrack: resolveEvTrack(),
    calibrationVersion: null,
    evFetchCap: null,
    sort,
    priceScope,
  };
  if (!/^[0-9]+$/.test(gameId)) {
    return { ...base, selectedGame: null, unavailableGames: [{ gameId: gameId || '', reason: 'invalid_game' }] };
  }
  const store = input.restorationStore === undefined ? configuredRestorationStore() : input.restorationStore;
  if (!store) {
    return { ...base, selectedGame: { gameId, awayAbbr: null, homeAbbr: null, found: false }, unavailableGames: [{ gameId, reason: 'unconfigured' }] };
  }
  let loaded: LoadedRestoration | null;
  try {
    loaded = await loadRestorationGame(store, gameId);
  } catch (err) {
    if (err instanceof PropsArchiveError && (err.code === 'corrupt' || err.code === 'not_covered' || err.code === 'too_large')) {
      const reason = err.code === 'corrupt' ? 'corrupt' : 'unavailable';
      return { ...base, selectedGame: { gameId, awayAbbr: null, homeAbbr: null, found: false }, unavailableGames: [{ gameId, reason }] };
    }
    throw err;
  }
  if (!loaded) {
    return { ...base, selectedGame: { gameId, awayAbbr: null, homeAbbr: null, found: false }, unavailableGames: [{ gameId, reason: 'missing' }] };
  }
  const marketType = (input.marketType || 'over_under').toLowerCase();
  const side = (input.side || 'all').toLowerCase();
  const playerName = (input.playerName ?? '').trim().toLowerCase();
  const propType = (input.propType ?? '').trim().toLowerCase();
  let allViews = viewClosing(loaded.artifact);
  if (input.playerNames) {
    const unnamed = [...new Set(allViews.filter((view) => !view.playerName?.trim()).map((view) => String(view.playerId)))];
    if (unnamed.length > 0) {
      let names = new Map<string, string>();
      try {
        names = await input.playerNames(unnamed);
      } catch {
        // Names are cosmetic. The closing lines still serve.
      }
      if (names.size > 0) {
        allViews = allViews.map((view) => view.playerName?.trim() ? view : { ...view, playerName: names.get(String(view.playerId)) ?? view.playerName });
      }
    }
  }
  const marketRows = allViews.filter((row) => {
    if (marketType !== 'all' && (row.marketType ?? '').toLowerCase() !== marketType) return false;
    if (side !== 'all' && (row.side ?? '').toLowerCase() !== side) return false;
    if (propType && (row.propType ?? '').toLowerCase() !== propType) return false;
    if (playerName && !(row.playerName ?? '').toLowerCase().includes(playerName)) return false;
    return true;
  });
  let views = marketRows.filter((row) => matchesBook(row.sportsbook, books));
  const pricePool = books.length <= 1 ? marketRows : views;
  views.sort((left, right) => input.dirAsc
    ? left.decisionAt.localeCompare(right.decisionAt)
    : right.decisionAt.localeCompare(left.decisionAt));
  const totalMatching = views.length;
  const offset = Math.max(input.offset ?? 0, 0);
  const limit = Math.max(input.limit ?? 100, 0);
  views = views.slice(offset, offset + limit);
  const prices = bestPrices(pricePool, views, books);
  const rows: PropsExplorerRow[] = views.map((view) => {
    const opposite = loaded.artifact.closing.rows.find((row) => {
      return cell(row, CLOSING_COLUMNS, 'player_id') === view.playerId
        && cell(row, CLOSING_COLUMNS, 'sportsbook') === view.sportsbook
        && cell(row, CLOSING_COLUMNS, 'prop_type') === view.propType
        && cell(row, CLOSING_COLUMNS, 'line_value') === view.lineValue
        && (cell(row, CLOSING_COLUMNS, 'market_type') ?? '').toLowerCase() === 'over_under'
        && (cell(row, CLOSING_COLUMNS, 'side') ?? '').toLowerCase() === (view.side?.toLowerCase() === 'over' ? 'under' : 'over');
    });
    const history = (view.marketType ?? '').toLowerCase() === 'over_under' ? movementHistory(loaded.artifact, view) : [];
    const movementAvailability: 'unavailable' | 'empty' | 'calculated' = loaded.artifact.snapshots.rowCount === 0
      ? 'unavailable'
      : history.length === 0 ? 'empty' : 'calculated';
    return {
      gameId: view.gameId,
      playerId: Number(view.playerId),
      playerName: view.playerName,
      sportsbook: view.sportsbook,
      propType: view.propType,
      marketType: view.marketType,
      side: view.side,
      lineValue: num(view.lineValue),
      oddsAmerican: view.oddsAmerican,
      oddsDecimal: view.oddsDecimal,
      impliedProbability: view.implied,
      fairProbability: (view.marketType ?? '').toLowerCase() === 'over_under'
        ? noVigProbability(view.implied, num(cell(opposite ?? [], CLOSING_COLUMNS, 'implied_probability')))
        : null,
      bestPrice: prices.get(view) ?? null,
      arb: null,
      movement: movementAvailability === 'calculated'
        ? computeMovement({ side: view.side, lineValue: num(view.lineValue), oddsAmerican: view.oddsAmerican, oddsDecimal: view.oddsDecimal }, history)
        : null,
      movementAvailability,
      snapshotAt: view.decisionAt,
      marketContext: 'historical',
      lineLabel: 'Historical closing line',
      paperBetAllowed: false,
      sourceTable: RESTORATION_PROPS_SOURCE,
      nbaPlayerId: null,
      awayTeamAbbr: null,
      homeTeamAbbr: null,
    };
  });
  return {
    ...base,
    rows,
    totalMatching,
    selectedGame: { gameId, awayAbbr: null, homeAbbr: null, found: true },
    historicalProvenance: provenanceFor(gameId, loaded.artifact),
    archiveRequests: {
      pointer: loaded.pointerRequests,
      object: loaded.objectRequests,
      elapsedMs: loaded.elapsedMs,
      cacheHit: loaded.objectRequests === 0,
    },
  };
}

export function restorationEvalRows(
  artifact: SourceRestorationArtifact,
  propType: string | null,
  outcomes: readonly PlayerOutcomeFixture[] = [],
) {
  const rows = viewClosing(artifact)
    .filter((row) => !propType || (row.propType ?? '').toLowerCase() === propType.toLowerCase())
    .map((row) => ({
      gameId: row.gameId,
      playerId: row.playerId,
      playerName: row.playerName,
      sportsbook: row.sportsbook,
      propType: row.propType,
      side: row.side,
      lineValue: num(row.lineValue),
      decisionAt: row.decisionAt,
      decisionClock: row.decisionClock,
      oddsAmerican: row.oddsAmerican,
      oddsDecimal: row.oddsDecimal,
      impliedProbability: row.implied,
      origin: 'preserved_research' as const,
    }));
  const scored = scorePreservedClosings({ rows, outcomes });
  return {
    ...scored,
    ambiguousDecisionClocks: scored.rows.filter((row) => row.decisionClock == null).length,
  };
}

export function preservedClosingVerdict(
  artifact: SourceRestorationArtifact,
  bet: { playerId: string; propType: string | null; side: string | null; lineValue: string | number | null }
): 'preserved' | 'ambiguous' | 'missing' {
  const line = bet.lineValue == null ? null : String(bet.lineValue);
  const match = viewClosing(artifact).find((row) => {
    return row.playerId === bet.playerId
      && (row.propType ?? '') === (bet.propType ?? '')
      && (row.side ?? '').toLowerCase() === (bet.side ?? '').toLowerCase()
      && row.lineValue === line;
  });
  if (!match) return 'missing';
  if (match.decisionClock == null) return 'ambiguous';
  return 'preserved';
}

export function researchClosingVerdict(
  closing: ReadonlyArray<{ playerId: string; propType: string; side: string; lineValue: string; clock: string | null }>,
  bet: { playerId: string; propType: string | null; side: string | null; lineValue: string | number | null }
): 'preserved' | 'ambiguous' | 'missing' {
  const line = bet.lineValue == null ? null : String(bet.lineValue);
  const match = closing.find((row) => row.playerId === bet.playerId
    && row.propType === (bet.propType ?? '')
    && row.side.toLowerCase() === (bet.side ?? '').toLowerCase()
    && row.lineValue === line);
  if (!match) return 'missing';
  if (match.clock == null) return 'ambiguous';
  return 'preserved';
}

export function firstSeenForGame(artifact: SourceRestorationArtifact): RestorationCell[][] {
  return artifact.firstSeen.rows;
}

export function restorationQuickBuilds(input: {
  sportsbook: string;
  preset: QuickBuildApiBody['preset'];
  gameIds: readonly string[];
  loadedGames: number;
  observationIds: number;
}): QuickBuildApiBody {
  return {
    status: 'empty',
    emptyReason: 'NO_SUCCESSFUL_PULL' satisfies QuickBuildEmptyReason,
    sportsbook: null,
    range: null,
    policy: null,
    priceNotice: QUICK_BUILD_PRICE_NOTICE,
    games: [],
    builds: [],
    generatedAt: new Date().toISOString(),
    preset: input.preset,
    snapshotClass: 'research_snapshot',
    limitations: [
      `Backup-derived observations for ${input.sportsbook}: ${input.observationIds} stored snapshot ids across ${input.loadedGames} games.`,
      'Source coverage is unavailable. These rows are not a complete pregame research sample.',
      `Backup ${RESTORATION_BACKUP_ID}.`,
    ],
  };
}
