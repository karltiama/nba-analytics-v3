/**
 * Read-only checksum that matches relationChecksum.
 * The statement is for a future production check. This module does not open a connection.
 */
import {
  CLOSING_COLUMNS,
  CLOSING_RELATION,
  FIRST_SEEN_COLUMNS,
  FIRST_SEEN_RELATION,
  SNAPSHOT_COLUMNS,
  SNAPSHOT_RELATION,
} from '@/lib/historical/props-source-restoration';

export const RECONCILIATION_RELATIONS = {
  snapshots: {
    relation: SNAPSHOT_RELATION,
    columns: SNAPSHOT_COLUMNS,
    orderBy: 'id::text',
    gameCast: 'integer',
  },
  closing: {
    relation: CLOSING_RELATION,
    columns: CLOSING_COLUMNS,
    orderBy: 'player_id, sportsbook, prop_type, side',
    gameCast: 'text',
  },
  firstSeen: {
    relation: FIRST_SEEN_RELATION,
    columns: FIRST_SEEN_COLUMNS,
    orderBy: 'player_id, sportsbook, prop_type, side',
    gameCast: 'text',
  },
} as const;

export type ReconciliationRelation = keyof typeof RECONCILIATION_RELATIONS;

const SESSION_SQL = [
  "SET TIME ZONE 'UTC'",
  "SET DateStyle = 'ISO, YMD'",
  'SET extra_float_digits = 3',
  "SET bytea_output = 'hex'",
] as const;

/** Session settings the archive extraction uses. Run these before the checksum statement. */
export function reconciliationSessionSql(): readonly string[] {
  return SESSION_SQL;
}

/**
 * One game, one relation. Returns a single hex checksum.
 * An empty game hashes the same trailing newline as relationChecksum([]).
 */
export function reconciliationChecksumSql(kind: ReconciliationRelation): string {
  const spec = RECONCILIATION_RELATIONS[kind];
  const cells = spec.columns.map(
    (column) => `CASE WHEN "${column}" IS NULL THEN 'null' ELSE to_json("${column}"::text)::text END`
  );
  return `SELECT encode(sha256(convert_to(body, 'UTF8')), 'hex') AS checksum
  FROM (
    SELECT COALESCE(string_agg('[' || array_to_string(ARRAY[${cells.join(', ')}], ',') || ']', E'\\n' ORDER BY ${spec.orderBy}), '') || E'\\n' AS body
      FROM ${spec.relation}
     WHERE game_id = $1::${spec.gameCast}
  ) AS hashed`;
}

/**
 * One row per game that still has rows in the relation.
 * The checksum uses the same cell text and order as reconciliationChecksumSql.
 * Games present only in the backup archive are not returned here and are not failures.
 */
export function reconciliationInventorySql(kind: ReconciliationRelation): string {
  const spec = RECONCILIATION_RELATIONS[kind];
  const cells = spec.columns.map(
    (column) => `CASE WHEN "${column}" IS NULL THEN 'null' ELSE to_json("${column}"::text)::text END`
  );
  const body = `COALESCE(string_agg('[' || array_to_string(ARRAY[${cells.join(', ')}], ',') || ']', E'\\n' ORDER BY ${spec.orderBy}), '') || E'\\n'`;
  return `SELECT game_id::text AS game_id,
       count(*)::int AS row_count,
       encode(sha256(convert_to(${body}, 'UTF8')), 'hex') AS checksum
  FROM ${spec.relation}
 GROUP BY game_id
 ORDER BY game_id::text`;
}
