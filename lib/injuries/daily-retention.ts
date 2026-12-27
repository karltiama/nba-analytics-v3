/**
 * Daily backup and cleanup of raw.player_injuries (lib/retention/daily-raw-retention.ts).
 *
 * The transition-coverage gate in lib/prune/injury-coverage-gate.ts is not used here. It looks for each
 * player's first raw row, so it reports gaps as soon as older raw rows are gone. The full raw copy in S3
 * is what makes missed history recoverable, so this job requires that copy instead.
 *
 * Deletes go through raw.expire_player_injuries_day, which repeats the age, count and id checks in SQL.
 */

import type { EntityManifest } from '@/scripts/archive/archive-entity-core';
import {
  mergeRetentionManifest,
  rawRetentionSql,
  runRawRetention,
  type RawRetentionSpec,
  type RetentionArchiveStore,
  type RetentionDayResult,
  type RetentionMode,
  type RetentionQuery,
  type RetentionReport,
} from '@/lib/retention/daily-raw-retention';

export { compareArchiveToRows } from '@/lib/retention/daily-raw-retention';

export const INJURY_RETENTION_DAYS = 7;
export const INJURY_RETENTION_MAX_DELETE_DAYS = 10;
export const INJURY_RETENTION_ENTITY = 'raw_player_injuries';
export const INJURY_RETENTION_TABLE = 'raw.player_injuries';
/** raw.expire_player_injuries_day refuses a larger day. */
export const INJURY_RETENTION_MAX_DAY_ROWS = 20_000;

const sql = rawRetentionSql(INJURY_RETENTION_TABLE, 'raw.expire_player_injuries_day');
export const INJURY_RETENTION_DAYS_SQL = sql.daysSql;
export const INJURY_RETENTION_ROWS_SQL = sql.rowsSql;
export const INJURY_RETENTION_DELETE_SQL = sql.deleteSql;

export const INJURY_RETENTION_SPEC: RawRetentionSpec = {
  entity: INJURY_RETENTION_ENTITY,
  table: INJURY_RETENTION_TABLE,
  retentionDays: INJURY_RETENTION_DAYS,
  maxDeleteDays: INJURY_RETENTION_MAX_DELETE_DAYS,
  maxDayRows: INJURY_RETENTION_MAX_DAY_ROWS,
  notes: 'Raw BDL injury rows. Partitioned by created_at ET; one object per finished day.',
  ...sql,
};

export type InjuryRetentionQuery = RetentionQuery;
export type InjuryArchiveStore = RetentionArchiveStore;
export type InjuryRetentionMode = RetentionMode;
export type InjuryDayResult = RetentionDayResult;
export type InjuryRetentionReport = RetentionReport;

export function mergeInjuryManifest(args: {
  existing: EntityManifest | null;
  entityPrefix: string;
  season: number;
  added: ReadonlyArray<{ day: string; rows: number }>;
  nowIso: string;
}): EntityManifest {
  return mergeRetentionManifest(INJURY_RETENTION_SPEC, args);
}

export function runInjuryRetention(input: Parameters<typeof runRawRetention>[1]): Promise<RetentionReport> {
  return runRawRetention(INJURY_RETENTION_SPEC, input);
}
