/**
 * Closing and first-seen rows from a verified observation archive.
 *
 * props-research.v1 grouped by player|sportsbook|propType|side without line value.
 * Same-side alternate thresholds at one RESPONSE_RECEIVED/pull therefore collided.
 *
 * props-research.v2 groups by fixed exact decimal threshold. Each threshold is its
 * own research market. Canonical main-market selection is unavailable unless the
 * provider certifies a main designation; BDL raw_json does not.
 *
 * Milestones stay out of research eligibility. Identical repeats at the same
 * instant/pull/threshold/price collapse before first-seen and closing selection.
 * Distinct prices for the same exact observation identity stay unresolved.
 *
 * preserveResearchRows copies an existing materialized row and does not sort again.
 * raw_json is not here. This artifact restores research rows, not provider bodies.
 */

import { createHash } from 'node:crypto';
import type { PropsObservationV1 } from '@/lib/historical/props-observation';

/** Previously published research. Do not write new artifacts under this schema. */
export const PROPS_RESEARCH_SCHEMA_V1 = 'props-research.v1' as const;
/** Current write schema: fixed-threshold research identity. */
export const PROPS_RESEARCH_SCHEMA = 'props-research.v2' as const;
export const PROPS_RESEARCH_SCHEMAS_READABLE = [PROPS_RESEARCH_SCHEMA, PROPS_RESEARCH_SCHEMA_V1] as const;
export type PropsResearchSchema = (typeof PROPS_RESEARCH_SCHEMAS_READABLE)[number];

export const PROPS_RESEARCH_MATERIALIZER_V1 = 'props-research-materializer.v1' as const;
export const PROPS_RESEARCH_MATERIALIZER = 'props-research-materializer.v2' as const;

export type ResearchGame = {
  gameId: string;
  season: string;
  startTime: string;
  status: string;
};

export type ResearchLine = {
  gameId: string;
  playerId: string;
  playerName: string | null;
  teamId: number | null;
  sportsbook: string;
  propType: string;
  marketType: string | null;
  side: string;
  lineValue: string;
  oddsAmerican: number | null;
  oddsDecimal: string | null;
  impliedProbability: string | null;
  at: string;
  clock: 'RESPONSE_RECEIVED' | 'LEGACY_CONTROLLER_TIME';
  gameStartTime: string;
  pullRunId: string | null;
  sourceObservationId: string;
};

export type ResearchOrigin = 'derived' | 'preserved';
export type ResearchProvenance = 'verified_observations' | 'relational_copy';
export type ResearchSourceCoverage = 'verified' | 'unavailable';
export type ResearchCompleteness = 'complete' | 'empty' | 'ambiguous';
/** How research markets are identified in this artifact. */
export type ResearchMarketIdentity = 'side_only' | 'fixed_threshold';
/**
 * Provider-certified canonical main selection.
 * unavailable: source does not certify a main line; do not invent one.
 */
export type CanonicalMainSelection = 'unavailable' | 'provider_certified';

export type ResearchArtifact = {
  schema: PropsResearchSchema;
  materializer: typeof PROPS_RESEARCH_MATERIALIZER | typeof PROPS_RESEARCH_MATERIALIZER_V1;
  gameId: string;
  season: string;
  gameStartTime: string;
  gameStatus: string;
  sourceObjectSha256: string | null;
  sourceObservationChecksum: string | null;
  provenance: ResearchProvenance;
  sourceCoverage: ResearchSourceCoverage;
  /** Fixed-threshold grouping (v2). Absent on legacy v1 artifacts. */
  marketIdentity?: ResearchMarketIdentity;
  /** Explicit canonical main status. Absent on legacy v1. */
  canonicalMainSelection?: CanonicalMainSelection;
  canonicalMainSelectionReason?: string | null;
  closingCount: number;
  firstSeenCount: number;
  closingChecksum: string;
  firstSeenChecksum: string;
  completeness: ResearchCompleteness;
  origin: ResearchOrigin;
  unresolvedClosing: string[];
  unresolvedFirstSeen: string[];
  materializedAt: string;
  closing: ResearchLine[];
  firstSeen: ResearchLine[];
};

export type ResearchMaterialization =
  | { status: 'ineligible'; reason: 'not_final' | 'missing_start' }
  | { status: 'ready'; artifact: ResearchArtifact };

const LINE_KEYS: (keyof ResearchLine)[] = [
  'gameId',
  'playerId',
  'playerName',
  'teamId',
  'sportsbook',
  'propType',
  'marketType',
  'side',
  'lineValue',
  'oddsAmerican',
  'oddsDecimal',
  'impliedProbability',
  'at',
  'clock',
  'gameStartTime',
  'pullRunId',
  'sourceObservationId',
];

export function researchLineText(row: ResearchLine): string {
  const ordered: Record<string, unknown> = {};
  for (const key of LINE_KEYS) ordered[key] = row[key];
  return JSON.stringify(ordered);
}

export function researchChecksum(rows: ResearchLine[]): string {
  const sorted = [...rows].sort((a, b) => researchLineText(a).localeCompare(researchLineText(b)));
  return createHash('sha256').update(`${sorted.map(researchLineText).join('\n')}\n`, 'utf8').digest('hex');
}

/** Exact threshold string from the source observation. Do not float-normalize. */
export function researchThresholdKey(lineValue: string): string {
  return lineValue;
}

export function researchMarketKey(row: {
  playerId: number | string;
  sportsbook: string | null;
  propType: string | null;
  side: string | null;
  lineValue: string | null;
}): string {
  return [
    String(row.playerId),
    row.sportsbook ?? '',
    row.propType ?? '',
    row.side ?? '',
    researchThresholdKey(row.lineValue ?? ''),
  ].join('|');
}

/** The CASE in the observed closing and first-seen statements. */
export function researchInstant(row: PropsObservationV1): { at: string; clock: ResearchLine['clock'] } | null {
  if (row.observationClock === 'RESPONSE_RECEIVED') {
    if (row.observedAt == null || Number.isNaN(Date.parse(row.observedAt))) return null;
    return { at: new Date(row.observedAt).toISOString(), clock: 'RESPONSE_RECEIVED' };
  }
  if (row.observationClock == null) {
    if (Number.isNaN(Date.parse(row.fetchedAt))) return null;
    return { at: new Date(row.fetchedAt).toISOString(), clock: 'LEGACY_CONTROLLER_TIME' };
  }
  return null;
}

function eligible(row: PropsObservationV1, game: ResearchGame, tipMs: number): { at: string; clock: ResearchLine['clock'] } | null {
  if (String(row.gameId) !== game.gameId) return null;
  if ((row.marketType ?? '').trim().toLowerCase() !== 'over_under') return null;
  const side = (row.side ?? '').trim().toLowerCase();
  if (side !== 'over' && side !== 'under') return null;
  if (row.lineValue == null || row.lineValue === '') return null;
  const instant = researchInstant(row);
  if (!instant) return null;
  const atMs = Date.parse(instant.at);
  if (!Number.isFinite(atMs) || atMs >= tipMs) return null;
  return instant;
}

function pullCompare(a: string | null, b: string | null, direction: 'asc' | 'desc'): number {
  if (a == null && b == null) return 0;
  if (a == null) return 1;
  if (b == null) return -1;
  const left = BigInt(a);
  const right = BigInt(b);
  const cmp = left < right ? -1 : left > right ? 1 : 0;
  return direction === 'asc' ? cmp : -cmp;
}

function priceKey(row: PropsObservationV1): string {
  return [
    row.oddsAmerican == null ? '' : String(row.oddsAmerican),
    row.oddsDecimal ?? '',
    row.impliedProbability ?? '',
  ].join('|');
}

/**
 * Collapse byte-identical threshold observations at the same acquisition instant
 * and pull. Distinct prices for the same market identity remain conflicts.
 */
function collapseIdentical(
  rows: Array<{ row: PropsObservationV1; at: string; clock: ResearchLine['clock'] }>
): Array<{ row: PropsObservationV1; at: string; clock: ResearchLine['clock'] }> {
  const best = new Map<string, { row: PropsObservationV1; at: string; clock: ResearchLine['clock'] }>();
  for (const item of rows) {
    const key = [item.at, item.row.pullRunId ?? '', priceKey(item.row)].join('|');
    const existing = best.get(key);
    if (!existing || item.row.id.localeCompare(existing.row.id) < 0) best.set(key, item);
  }
  return [...best.values()];
}

function decide(
  rows: Array<{ row: PropsObservationV1; at: string; clock: ResearchLine['clock'] }>,
  direction: 'asc' | 'desc'
): { row: PropsObservationV1; at: string; clock: ResearchLine['clock'] } | null {
  const collapsed = collapseIdentical(rows);
  const ordered = [...collapsed].sort((a, b) => {
    const time = direction === 'asc' ? a.at.localeCompare(b.at) : b.at.localeCompare(a.at);
    if (time !== 0) return time;
    return pullCompare(a.row.pullRunId, b.row.pullRunId, direction);
  });
  const winner = ordered[0];
  if (!winner) return null;
  const tied = ordered.filter((item) => item.at === winner.at && pullCompare(item.row.pullRunId, winner.row.pullRunId, 'asc') === 0);
  if (tied.length !== 1) return null;
  return winner;
}

function toLine(chosen: { row: PropsObservationV1; at: string; clock: ResearchLine['clock'] }, game: ResearchGame): ResearchLine {
  const row = chosen.row;
  return {
    gameId: game.gameId,
    playerId: String(row.playerId),
    playerName: row.playerName,
    teamId: row.teamId,
    sportsbook: row.sportsbook ?? '',
    propType: row.propType ?? '',
    marketType: row.marketType,
    side: row.side ?? '',
    lineValue: row.lineValue ?? '',
    oddsAmerican: row.oddsAmerican,
    oddsDecimal: row.oddsDecimal,
    impliedProbability: row.impliedProbability,
    at: chosen.at,
    clock: chosen.clock,
    gameStartTime: new Date(game.startTime).toISOString(),
    pullRunId: row.pullRunId,
    sourceObservationId: row.id,
  };
}

export function materializeResearch(input: {
  game: ResearchGame;
  observations: PropsObservationV1[];
  sourceObjectSha256: string;
  sourceObservationChecksum: string;
}): ResearchMaterialization {
  if (input.game.status !== 'Final') {
    return { status: 'ineligible', reason: 'not_final' };
  }
  if (Number.isNaN(Date.parse(input.game.startTime))) {
    return { status: 'ineligible', reason: 'missing_start' };
  }
  const tipMs = Date.parse(input.game.startTime);
  const groups = new Map<string, Array<{ row: PropsObservationV1; at: string; clock: ResearchLine['clock'] }>>();
  for (const row of input.observations) {
    const instant = eligible(row, input.game, tipMs);
    if (!instant) continue;
    const key = researchMarketKey(row);
    const list = groups.get(key) ?? [];
    list.push({ row, ...instant });
    groups.set(key, list);
  }
  const closing: ResearchLine[] = [];
  const firstSeen: ResearchLine[] = [];
  const unresolvedClosing: string[] = [];
  const unresolvedFirstSeen: string[] = [];
  for (const [key, list] of groups) {
    const close = decide(list, 'desc');
    const open = decide(list, 'asc');
    if (close) closing.push(toLine(close, input.game));
    else unresolvedClosing.push(key);
    if (open) firstSeen.push(toLine(open, input.game));
    else unresolvedFirstSeen.push(key);
  }
  const times = input.observations.map((row) => Date.parse(row.fetchedAt)).filter((value) => Number.isFinite(value));
  const unresolved = unresolvedClosing.length > 0 || unresolvedFirstSeen.length > 0;
  const artifact: ResearchArtifact = {
    schema: PROPS_RESEARCH_SCHEMA,
    materializer: PROPS_RESEARCH_MATERIALIZER,
    gameId: input.game.gameId,
    season: input.game.season,
    gameStartTime: new Date(input.game.startTime).toISOString(),
    gameStatus: input.game.status,
    sourceObjectSha256: input.sourceObjectSha256,
    sourceObservationChecksum: input.sourceObservationChecksum,
    provenance: 'verified_observations',
    sourceCoverage: 'verified',
    marketIdentity: 'fixed_threshold',
    canonicalMainSelection: 'unavailable',
    canonicalMainSelectionReason: 'provider_does_not_certify_main_line',
    closingCount: closing.length,
    firstSeenCount: firstSeen.length,
    closingChecksum: researchChecksum(closing),
    firstSeenChecksum: researchChecksum(firstSeen),
    completeness: unresolved ? 'ambiguous' : closing.length === 0 && firstSeen.length === 0 ? 'empty' : 'complete',
    origin: 'derived',
    unresolvedClosing,
    unresolvedFirstSeen,
    materializedAt: new Date(Math.max(...times, tipMs)).toISOString(),
    closing,
    firstSeen,
  };
  return { status: 'ready', artifact };
}

/**
 * Copies rows that were already materialized. It does not run the closing sort again.
 * The copy does not invent an observation checksum. Source coverage stays unavailable
 * until a real observation archive is verified by a separate step.
 */
export function preserveResearchRows(input: {
  game: ResearchGame;
  closing: ResearchLine[];
  firstSeen: ResearchLine[];
}): ResearchArtifact {
  return {
    schema: PROPS_RESEARCH_SCHEMA,
    materializer: PROPS_RESEARCH_MATERIALIZER,
    gameId: input.game.gameId,
    season: input.game.season,
    gameStartTime: new Date(input.game.startTime).toISOString(),
    gameStatus: input.game.status,
    sourceObjectSha256: null,
    sourceObservationChecksum: null,
    provenance: 'relational_copy',
    sourceCoverage: 'unavailable',
    marketIdentity: 'fixed_threshold',
    canonicalMainSelection: 'unavailable',
    canonicalMainSelectionReason: 'provider_does_not_certify_main_line',
    closingCount: input.closing.length,
    firstSeenCount: input.firstSeen.length,
    closingChecksum: researchChecksum(input.closing),
    firstSeenChecksum: researchChecksum(input.firstSeen),
    completeness: input.closing.length === 0 && input.firstSeen.length === 0 ? 'empty' : 'complete',
    origin: 'preserved',
    unresolvedClosing: [],
    unresolvedFirstSeen: [],
    materializedAt: new Date(input.game.startTime).toISOString(),
    closing: input.closing,
    firstSeen: input.firstSeen,
  };
}

/** research.v_prop_eval_units bet_won. A push is false. An unknown side or stat is null. */
export function betWon(side: string, lineValue: string, stat: number | null): boolean | null {
  if (stat == null || !Number.isFinite(stat)) return null;
  const line = Number(lineValue);
  if (!Number.isFinite(line)) return null;
  const normalized = side.trim().toLowerCase();
  if (normalized === 'over') return stat > line;
  if (normalized === 'under') return stat < line;
  return null;
}

export function statForProp(propType: string, outcome: { pts: number | null; reb: number | null; ast: number | null; threes: number | null }): number | null {
  const prop = propType.trim().toLowerCase();
  const sum = (values: Array<number | null>) => values.reduce<number>((total, value) => total + (value ?? 0), 0);
  if (prop === 'points' || prop === 'pts') return outcome.pts;
  if (prop === 'rebounds' || prop === 'reb') return outcome.reb;
  if (prop === 'assists' || prop === 'ast') return outcome.ast;
  if (prop === 'threes') return outcome.threes;
  if (prop === 'points_rebounds_assists' || prop === 'pra') return sum([outcome.pts, outcome.reb, outcome.ast]);
  if (prop === 'points_assists' || prop === 'pa') return sum([outcome.pts, outcome.ast]);
  if (prop === 'points_rebounds' || prop === 'pr') return sum([outcome.pts, outcome.reb]);
  if (prop === 'rebounds_assists' || prop === 'ra') return sum([outcome.reb, outcome.ast]);
  return null;
}
