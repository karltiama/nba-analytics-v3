/**
 * Bounded retention for props control rows that remain after S3-first publication.
 * Active, pending, incomplete, and not-yet-finalized runs stay.
 * The 212,992-byte reservation is not changed here.
 */
export const PROPS_CONTROL_BATCH_LIMIT = 25;
export const PROPS_CONTROL_RELATIONS = [
  'raw.player_prop_game_runs',
  'raw.player_prop_pull_runs',
  'raw.player_prop_daily_attempts',
] as const;

export const PROPS_CONTROL_ELIGIBLE_GAME_RUNS_SQL = `
SELECT gr.pull_run_id::text AS pull_run_id,
       gr.game_id,
       gr.status,
       gr.archive_status,
       gr.archive_key,
       gr.completed_at
FROM raw.player_prop_game_runs gr
WHERE gr.status IN ('success', 'error')
  AND gr.archive_status = 'archived'
  AND gr.archive_key IS NOT NULL
  AND gr.completed_at IS NOT NULL
  AND gr.completed_at < now() - make_interval(days => $1::int)
  AND NOT EXISTS (
    SELECT 1 FROM raw.player_prop_game_runs open_run
    WHERE open_run.game_id = gr.game_id
      AND (open_run.status = 'started' OR open_run.archive_status IN ('pending', 'failed'))
  )
ORDER BY gr.completed_at, gr.pull_run_id
LIMIT $2
`.trim();

export function propsControlMode(env: NodeJS.ProcessEnv = process.env): 'disabled' | 'plan' | 'execute' {
  if (env.PROPS_CONTROL_RETENTION === 'plan') return 'plan';
  if (env.PROPS_CONTROL_RETENTION === 'execute' && env.PROPS_CONTROL_RETENTION_EXECUTE === 'authorized') return 'execute';
  return 'disabled';
}

export type ControlRun = {
  pullRunId: string;
  gameId: string;
  status: string;
  archiveStatus: string;
  archiveKey: string | null;
  completedAt: string | null;
};

type Query = (sql: string, params?: readonly unknown[]) => Promise<{ rows: readonly Record<string, unknown>[] }>;

export async function runPropsControlRetention(input: {
  env?: NodeJS.ProcessEnv;
  query: Query;
  finalizedGameIds: ReadonlySet<string>;
  hotWindowDays?: number;
  archiveMetadata?: (runs: readonly ControlRun[]) => Promise<void>;
}): Promise<{ status: 'disabled' | 'planned' | 'executed' | 'blocked'; eligible: number; expired: number; preserved: number; reason?: string }> {
  const mode = propsControlMode(input.env);
  if (mode === 'disabled') return { status: 'disabled', eligible: 0, expired: 0, preserved: 0 };
  const days = input.hotWindowDays ?? 14;
  const selected = await input.query(PROPS_CONTROL_ELIGIBLE_GAME_RUNS_SQL, [days, PROPS_CONTROL_BATCH_LIMIT]);
  const runs = selected.rows.map((row) => ({
    pullRunId: String(row.pull_run_id),
    gameId: String(row.game_id),
    status: String(row.status),
    archiveStatus: String(row.archive_status),
    archiveKey: row.archive_key == null ? null : String(row.archive_key),
    completedAt: row.completed_at == null ? null : String(row.completed_at),
  }));
  const ready = runs.filter((run) => input.finalizedGameIds.has(run.gameId));
  const preserved = runs.length - ready.length;
  if (mode === 'plan') return { status: 'planned', eligible: ready.length, expired: 0, preserved };
  if (ready.length === 0) return { status: 'executed', eligible: 0, expired: 0, preserved };
  if (!input.archiveMetadata) return { status: 'blocked', eligible: ready.length, expired: 0, preserved, reason: 'metadata_archive_required' };
  await input.archiveMetadata(ready);
  let expired = 0;
  for (const run of ready) {
    const deleted = await input.query(
      `DELETE FROM raw.player_prop_game_runs
        WHERE pull_run_id = $1::bigint AND game_id = $2
          AND status IN ('success', 'error')
          AND archive_status = 'archived'
        RETURNING game_id`,
      [run.pullRunId, run.gameId],
    );
    expired += deleted.rows.length;
  }
  const pulls = await input.query(
    `DELETE FROM raw.player_prop_pull_runs pr
      WHERE pr.pull_run_id IN (
        SELECT old.pull_run_id
          FROM raw.player_prop_pull_runs old
         WHERE old.status IN ('success', 'error')
           AND old.completed_at < now() - make_interval(days => $1::int)
           AND NOT EXISTS (
             SELECT 1 FROM raw.player_prop_game_runs gr WHERE gr.pull_run_id = old.pull_run_id
           )
         ORDER BY old.completed_at
         LIMIT $2
      )
      RETURNING pr.pull_run_id`,
    [days, PROPS_CONTROL_BATCH_LIMIT],
  );
  const daysExpired = await input.query(
    `DELETE FROM raw.player_prop_daily_attempts
      WHERE et_day IN (
        SELECT et_day FROM raw.player_prop_daily_attempts
         WHERE et_day < ((now() AT TIME ZONE 'America/New_York')::date - $1::int)
         ORDER BY et_day
         LIMIT $2
      )
      RETURNING et_day`,
    [days, PROPS_CONTROL_BATCH_LIMIT],
  );
  return { status: 'executed', eligible: ready.length, expired: expired + pulls.rows.length + daysExpired.rows.length, preserved };
}
