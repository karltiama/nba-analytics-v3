/**
 * Daily backup and cleanup of raw.odds_snapshots (lib/retention/daily-raw-retention.ts).
 *
 * Raw odds rows are read live only for the pull being promoted (pregame-market.ts, by pull_run_id).
 * Line movement and closing lines are served from analytics.game_odds_history and game_odds_current,
 * which this job never touches. The S3 copy keeps every raw row, so a rebuild stays possible.
 *
 * The compact-coverage gate in lib/prune/odds-coverage-gate.ts is not used: rows that were never
 * promoted (post-tip snapshots) would block their day forever, and deleting them changes no served data.
 *
 * Deletes go through raw.expire_odds_snapshots_day, which repeats the age, count and id checks in SQL.
 */

import {
  rawRetentionSql,
  runRawRetention,
  type RawRetentionSpec,
  type RetentionReport,
} from '@/lib/retention/daily-raw-retention';

export const ODDS_RETENTION_DAYS = 14;
export const ODDS_RETENTION_MAX_DELETE_DAYS = 10;
export const ODDS_RETENTION_ENTITY = 'raw_odds_snapshots';
export const ODDS_RETENTION_TABLE = 'raw.odds_snapshots';
/** raw.expire_odds_snapshots_day refuses a larger day. The busiest day so far had 3,204 rows. */
export const ODDS_RETENTION_MAX_DAY_ROWS = 20_000;

export const ODDS_RETENTION_SPEC: RawRetentionSpec = {
  entity: ODDS_RETENTION_ENTITY,
  table: ODDS_RETENTION_TABLE,
  retentionDays: ODDS_RETENTION_DAYS,
  maxDeleteDays: ODDS_RETENTION_MAX_DELETE_DAYS,
  maxDayRows: ODDS_RETENTION_MAX_DAY_ROWS,
  notes: 'Raw BDL game-odds rows. Partitioned by created_at ET; one object per finished day.',
  ...rawRetentionSql(ODDS_RETENTION_TABLE, 'raw.expire_odds_snapshots_day'),
};

export function runOddsRetention(input: Parameters<typeof runRawRetention>[1]): Promise<RetentionReport> {
  return runRawRetention(ODDS_RETENTION_SPEC, input);
}
