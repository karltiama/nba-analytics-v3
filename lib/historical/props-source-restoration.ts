/**
 * Lossless copy of one game's stored rows.
 *
 * props-observations.v1 is the analytical archive. It drops raw_json, replaces
 * the stored uuid with a derived id, and cannot represent a snapshot that was
 * never captured. props-research.v2 is the analytical closing and first-seen
 * contract. Its clock is a non-null label, and each line carries a source
 * observation id. Production decision_clock is nullable, and a copied research
 * row has no observation id.
 *
 * This schema stores the Postgres text of every authoritative column, including
 * nulls. It does not add a clock label or an observation hash that the row did
 * not contain. New research writes props-research.v2; readers still accept v1. Provenance fields
 * on that schema do not describe a different document.
 */

import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { PropsArchiveError, gunzipBounded } from '@/lib/historical/props-observation-archive';
import {
  PROPS_ARCHIVE_MAX_COMPRESSED_BYTES,
  PROPS_ARCHIVE_MAX_DECOMPRESSED_BYTES,
  PROPS_ARCHIVE_MAX_OBSERVATIONS,
  sha256Buffer,
} from '@/lib/historical/props-observation';

export const PROPS_SOURCE_RESTORATION_SCHEMA = 'props-source-restoration.v1' as const;
export const RESTORATION_MAX_ROWS = PROPS_ARCHIVE_MAX_OBSERVATIONS;

export const SNAPSHOT_RELATION = 'raw.player_prop_snapshots_v2';
export const CLOSING_RELATION = 'research.prop_decision_lines';
export const FIRST_SEEN_RELATION = 'research.prop_first_seen_lines';

/** Production ordinal order, including columns added after the base CREATE TABLE. */
export const SNAPSHOT_COLUMNS = [
  'id',
  'game_id',
  'player_id',
  'player_name',
  'team_id',
  'sportsbook',
  'prop_type',
  'market_type',
  'side',
  'line_value',
  'odds_american',
  'odds_decimal',
  'implied_probability',
  'fetched_at',
  'raw_json',
  'pull_run_id',
  'observed_at',
  'controller_enqueued_at',
  'provider_updated_at',
  'observation_clock',
] as const;

export const CLOSING_COLUMNS = [
  'game_id',
  'player_id',
  'player_name',
  'team_id',
  'sportsbook',
  'prop_type',
  'market_type',
  'side',
  'line_value',
  'odds_american',
  'odds_decimal',
  'implied_probability',
  'decision_at',
  'game_start_time',
  'materialized_at',
  'decision_clock',
] as const;

export const FIRST_SEEN_COLUMNS = [
  'game_id',
  'player_id',
  'player_name',
  'team_id',
  'sportsbook',
  'prop_type',
  'market_type',
  'side',
  'line_value',
  'odds_american',
  'odds_decimal',
  'implied_probability',
  'first_seen_at',
  'first_seen_clock',
  'game_start_time',
  'materialized_at',
] as const;

export const SNAPSHOT_CASTS = [
  'uuid',
  'integer',
  'integer',
  'text',
  'integer',
  'text',
  'text',
  'text',
  'text',
  'numeric',
  'integer',
  'numeric',
  'numeric',
  'timestamptz',
  'jsonb',
  'bigint',
  'timestamptz',
  'timestamptz',
  'timestamptz',
  'text',
] as const;

export const CLOSING_CASTS = [
  'text',
  'text',
  'text',
  'integer',
  'text',
  'text',
  'text',
  'text',
  'numeric',
  'integer',
  'numeric',
  'numeric',
  'timestamptz',
  'timestamptz',
  'timestamptz',
  'text',
] as const;

export const FIRST_SEEN_CASTS = [
  'text',
  'text',
  'text',
  'integer',
  'text',
  'text',
  'text',
  'text',
  'numeric',
  'integer',
  'numeric',
  'numeric',
  'timestamptz',
  'text',
  'timestamptz',
  'timestamptz',
] as const;

/** information_schema.udt_name for the production columns, in ordinal order. */
export const SNAPSHOT_UDTS = [
  'uuid', 'int4', 'int4', 'text', 'int4', 'text', 'text', 'text', 'text', 'numeric', 'int4', 'numeric', 'numeric',
  'timestamptz', 'jsonb', 'int8', 'timestamptz', 'timestamptz', 'timestamptz', 'text',
] as const;

export const CLOSING_UDTS = [
  'text', 'text', 'text', 'int4', 'text', 'text', 'text', 'text', 'numeric', 'int4', 'numeric', 'numeric',
  'timestamptz', 'timestamptz', 'timestamptz', 'text',
] as const;

export const FIRST_SEEN_UDTS = [
  'text', 'text', 'text', 'int4', 'text', 'text', 'text', 'text', 'numeric', 'int4', 'numeric', 'numeric',
  'timestamptz', 'text', 'timestamptz', 'timestamptz',
] as const;

export function assertRelationContract(
  live: ReadonlyArray<{ name: string; udt: string }>,
  names: readonly string[],
  udts: readonly string[]
): void {
  if (live.length !== names.length || names.length !== udts.length) {
    throw new PropsArchiveError('not_covered', 'restoration relation schema changed');
  }
  for (let index = 0; index < names.length; index += 1) {
    if (live[index]?.name !== names[index] || live[index]?.udt !== udts[index]) {
      throw new PropsArchiveError('not_covered', 'restoration relation schema changed');
    }
  }
}

export type RestorationCell = string | null;

export type RestorationRelation = {
  relation: string;
  columns: readonly string[];
  rows: RestorationCell[][];
  rowCount: number;
  checksum: string;
};

export type SourceRestorationArtifact = {
  schema: typeof PROPS_SOURCE_RESTORATION_SCHEMA;
  gameId: string;
  provenance: 'relational_copy';
  sourceCoverage: 'unavailable';
  snapshots: RestorationRelation;
  closing: RestorationRelation;
  firstSeen: RestorationRelation;
};

export function relationChecksum(rows: RestorationCell[][]): string {
  const body = `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;
  return createHash('sha256').update(body, 'utf8').digest('hex');
}

export function buildRelation(relation: string, columns: readonly string[], rows: RestorationCell[][]): RestorationRelation {
  if (rows.length > RESTORATION_MAX_ROWS) throw new PropsArchiveError('too_large', 'restoration row count exceeds the cap');
  for (const row of rows) {
    if (row.length !== columns.length) throw new PropsArchiveError('corrupt', 'restoration row width does not match the columns');
  }
  return {
    relation,
    columns,
    rows,
    rowCount: rows.length,
    checksum: relationChecksum(rows),
  };
}

export function buildRestorationArtifact(input: {
  gameId: string;
  snapshots: RestorationCell[][];
  closing: RestorationCell[][];
  firstSeen: RestorationCell[][];
  snapshotRelation?: string;
  closingRelation?: string;
  firstSeenRelation?: string;
}): SourceRestorationArtifact {
  if (!/^[0-9]+$/.test(input.gameId)) throw new PropsArchiveError('not_covered', 'restoration game id is invalid');
  return {
    schema: PROPS_SOURCE_RESTORATION_SCHEMA,
    gameId: input.gameId,
    provenance: 'relational_copy',
    sourceCoverage: 'unavailable',
    snapshots: buildRelation(input.snapshotRelation ?? SNAPSHOT_RELATION, SNAPSHOT_COLUMNS, input.snapshots),
    closing: buildRelation(input.closingRelation ?? CLOSING_RELATION, CLOSING_COLUMNS, input.closing),
    firstSeen: buildRelation(input.firstSeenRelation ?? FIRST_SEEN_RELATION, FIRST_SEEN_COLUMNS, input.firstSeen),
  };
}

export function restorationChecksum(artifact: SourceRestorationArtifact): string {
  return createHash('sha256')
    .update(`${artifact.snapshots.checksum}\n${artifact.closing.checksum}\n${artifact.firstSeen.checksum}\n`, 'utf8')
    .digest('hex');
}

export function encodeRestoration(artifact: SourceRestorationArtifact): { body: Buffer; sha256: string; logicalBytes: number } {
  assertRestoration(artifact);
  const logical = Buffer.from(`${JSON.stringify(artifact)}\n`, 'utf8');
  if (logical.length > PROPS_ARCHIVE_MAX_DECOMPRESSED_BYTES) throw new PropsArchiveError('too_large', 'restoration artifact exceeds the output cap');
  const body = gzipSync(logical);
  if (body.length > PROPS_ARCHIVE_MAX_COMPRESSED_BYTES) throw new PropsArchiveError('too_large', 'restoration artifact exceeds the object cap');
  return { body, sha256: sha256Buffer(body), logicalBytes: logical.length };
}

export function assertRestoration(artifact: SourceRestorationArtifact): void {
  if (artifact.schema !== PROPS_SOURCE_RESTORATION_SCHEMA) throw new PropsArchiveError('unsupported_schema', 'restoration schema is unsupported');
  if (artifact.provenance !== 'relational_copy') throw new PropsArchiveError('incomplete', 'a restoration copy must stay a relational copy');
  if (artifact.sourceCoverage !== 'unavailable') throw new PropsArchiveError('incomplete', 'restoration source coverage is unavailable');
  for (const part of [artifact.snapshots, artifact.closing, artifact.firstSeen]) {
    if (part.rowCount !== part.rows.length) throw new PropsArchiveError('corrupt', 'restoration count does not match the rows');
    if (part.checksum !== relationChecksum(part.rows)) throw new PropsArchiveError('corrupt', 'restoration checksum does not match the rows');
  }
}

export async function decodeRestoration(body: Buffer, expectedSha256: string): Promise<SourceRestorationArtifact> {
  if (sha256Buffer(body) !== expectedSha256) throw new PropsArchiveError('corrupt', 'restoration object checksum does not match');
  const text = (await gunzipBounded(body, PROPS_ARCHIVE_MAX_DECOMPRESSED_BYTES)).toString('utf8');
  let artifact: SourceRestorationArtifact;
  try {
    artifact = JSON.parse(text) as SourceRestorationArtifact;
  } catch {
    throw new PropsArchiveError('corrupt', 'restoration object is not json');
  }
  assertRestoration(artifact);
  return artifact;
}

export function rowsEqual(left: RestorationCell[][], right: RestorationCell[][]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    if (a.length !== b.length) return false;
    for (let cell = 0; cell < a.length; cell += 1) {
      if (a[cell] !== b[cell]) return false;
    }
  }
  return true;
}
