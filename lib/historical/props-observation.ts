/**
 * Versioned analytical observation. This is not the provider response body.
 * raw_json stays in the immutable provider archive. player_id and team_id are
 * the provider identifiers this schema keeps.
 *
 * Order is fetched_at, then id. computeMovement keeps the first row for a
 * side and line inside one timestamp, and the last row when it scores the
 * main line. The sort makes both choices stable. Rows are not dropped.
 */

import { createHash } from 'node:crypto';
import { computeMovement, type MovementObservation, type PropsExplorerMovement } from '@/lib/betting/props-explorer-movement';

export const PROPS_OBSERVATION_SCHEMA = 'props-observations.v1' as const;

/**
 * Compressed game object. Checked before the body is buffered.
 * Dec 2026 measured: ~1.5 MB for the largest 5-pull game (38,164 rows).
 */
export const PROPS_ARCHIVE_MAX_COMPRESSED_BYTES = 8_000_000;
/**
 * Unzipped JSON. A small gzip that expands past this is refused.
 * Dec 2026 measured: ~478 bytes per observation, ~18 MB for a 38k-row game.
 */
export const PROPS_ARCHIVE_MAX_DECOMPRESSED_BYTES = 64_000_000;
/**
 * November games measured ~5,000 rows; Dec 14-15 games measured 30,584-38,164
 * (5 pulls of ~6-9k rows). The old 20,000 cap blocked every game from Dec 15.
 * This leaves ~3x headroom while one game is still decompressed at a time.
 */
export const PROPS_ARCHIVE_MAX_OBSERVATIONS = 120_000;
export const PROPS_ARCHIVE_MAX_POINTER_BYTES = 65_536;
/** One game is decompressed at a time. A slate may name this many games. */
export const PROPS_ARCHIVE_MAX_GAMES_PER_QUERY = 32;

export type PropsObservationV1 = {
  schema: typeof PROPS_OBSERVATION_SCHEMA;
  id: string;
  gameId: number;
  playerId: number;
  playerName: string | null;
  teamId: number | null;
  sportsbook: string | null;
  propType: string | null;
  marketType: string | null;
  side: string | null;
  lineValue: string | null;
  oddsAmerican: number | null;
  oddsDecimal: string | null;
  impliedProbability: string | null;
  fetchedAt: string;
  observedAt: string | null;
  observationClock: 'RESPONSE_RECEIVED' | null;
  pullRunId: string | null;
};

export type QuickBuildObservationRow = {
  playerId: string;
  gameId: string;
  market: string;
  side: string;
  line: string;
  sportsbook: string;
  oddsAmerican: number | null;
  pullRunId: string;
  observedAt: string;
  observationClock: 'RESPONSE_RECEIVED';
};

const KEYS: (keyof PropsObservationV1)[] = [
  'schema',
  'id',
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
  'fetchedAt',
  'observedAt',
  'observationClock',
  'pullRunId',
];

export function compareObservations(a: PropsObservationV1, b: PropsObservationV1): number {
  const time = a.fetchedAt.localeCompare(b.fetchedAt);
  if (time !== 0) return time;
  return a.id.localeCompare(b.id);
}

export function canonicalObservationLine(row: PropsObservationV1): string {
  const ordered: Record<string, unknown> = {};
  for (const key of KEYS) ordered[key] = row[key];
  return JSON.stringify(ordered);
}

export function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function sha256Buffer(body: Buffer): string {
  return createHash('sha256').update(body).digest('hex');
}

export function observationChecksum(rows: PropsObservationV1[]): string {
  return sha256Text(rows.map(canonicalObservationLine).join('\n') + '\n');
}

export function sourceIdChecksum(rows: PropsObservationV1[]): string {
  return sha256Text([...rows.map((row) => row.id)].sort().join('\n'));
}

export function assertObservation(row: PropsObservationV1): void {
  if (row.schema !== PROPS_OBSERVATION_SCHEMA) throw new Error('unsupported observation schema');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(row.id)) {
    throw new Error('observation id is not a uuid');
  }
  if (!Number.isInteger(row.gameId) || row.gameId <= 0) throw new Error('observation game id is invalid');
  if (!Number.isInteger(row.playerId)) throw new Error('observation player id is invalid');
  if (!row.fetchedAt || Number.isNaN(Date.parse(row.fetchedAt))) throw new Error('observation fetched_at is invalid');
  if (row.observationClock != null && row.observationClock !== 'RESPONSE_RECEIVED') {
    throw new Error('observation clock is invalid');
  }
  if (row.observationClock === 'RESPONSE_RECEIVED' && (row.observedAt == null || Number.isNaN(Date.parse(row.observedAt)))) {
    throw new Error('observation clock is missing observed_at');
  }
  if (row.observationClock == null && row.observedAt != null) throw new Error('observed_at without a clock is invalid');
}

export function sortObservations(rows: PropsObservationV1[]): PropsObservationV1[] {
  const ids = new Set<string>();
  const sorted = [...rows].sort(compareObservations);
  for (const row of sorted) {
    assertObservation(row);
    if (ids.has(row.id)) throw new Error('observation id is duplicated');
    ids.add(row.id);
  }
  if (sorted.length > PROPS_ARCHIVE_MAX_OBSERVATIONS) throw new Error('observation count exceeds the archive cap');
  return sorted;
}

function bookOf(value: string | null): string {
  return (value ?? '').trim().toLowerCase();
}

export function movementHistory(rows: PropsObservationV1[], key: { gameId: number; playerId: number; sportsbook: string; propType: string }): MovementObservation[] {
  const book = bookOf(key.sportsbook);
  return rows
    .filter(
      (row) =>
        row.gameId === key.gameId &&
        row.playerId === key.playerId &&
        row.propType === key.propType &&
        bookOf(row.sportsbook) === book &&
        (row.marketType ?? '').trim().toLowerCase() === 'over_under' &&
        row.lineValue != null &&
        row.lineValue !== ''
    )
    .sort(compareObservations)
    .map((row) => ({
      side: row.side == null ? null : row.side.toLowerCase(),
      lineValue: Number(row.lineValue),
      oddsAmerican: row.oddsAmerican,
      oddsDecimal: row.oddsDecimal == null ? null : Number(row.oddsDecimal),
      observedAt: row.fetchedAt,
    }));
}

export function movementFor(
  rows: PropsObservationV1[],
  key: {
    gameId: number;
    playerId: number;
    sportsbook: string;
    propType: string;
    side: string | null;
    lineValue: number | null;
    oddsAmerican: number | null;
    oddsDecimal: number | null;
  }
): PropsExplorerMovement | null {
  return computeMovement(
    { side: key.side, lineValue: key.lineValue, oddsAmerican: key.oddsAmerican, oddsDecimal: key.oddsDecimal },
    movementHistory(rows, key)
  );
}

export function pullClock(rows: PropsObservationV1[], pullRunId: string, gameId: number): { snapshotRows: number; responseRows: number } {
  const matched = rows.filter((row) => row.pullRunId === pullRunId && row.gameId === gameId);
  const responseRows = matched.filter((row) => row.observationClock === 'RESPONSE_RECEIVED' && row.observedAt != null).length;
  return { snapshotRows: matched.length, responseRows };
}

export function quickBuildObservations(
  rows: PropsObservationV1[],
  input: { pullRunId: string; gameId: number; sportsbook: string; propTypes: readonly string[] }
): QuickBuildObservationRow[] {
  const book = bookOf(input.sportsbook);
  const props = new Set(input.propTypes.map((prop) => prop.toLowerCase()));
  return rows
    .filter((row) => {
      if (row.pullRunId !== input.pullRunId || row.gameId !== input.gameId) return false;
      if (bookOf(row.sportsbook) !== book) return false;
      if ((row.marketType ?? '').trim().toLowerCase() !== 'over_under') return false;
      const side = (row.side ?? '').trim().toLowerCase();
      if (side !== 'over' && side !== 'under') return false;
      if (!props.has((row.propType ?? '').trim().toLowerCase())) return false;
      return row.observationClock === 'RESPONSE_RECEIVED' && row.observedAt != null && row.lineValue != null && row.lineValue !== '';
    })
    .sort(compareObservations)
    .map((row) => ({
      playerId: String(row.playerId),
      gameId: String(row.gameId),
      market: row.propType ?? '',
      side: (row.side ?? '').toLowerCase(),
      line: row.lineValue ?? '',
      sportsbook: row.sportsbook ?? '',
      oddsAmerican: row.oddsAmerican,
      pullRunId: row.pullRunId ?? '',
      observedAt: new Date(row.observedAt ?? '').toISOString(),
      observationClock: 'RESPONSE_RECEIVED' as const,
    }));
}
