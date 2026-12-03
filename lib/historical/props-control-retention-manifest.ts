/**
 * Exact bounded retention manifest for the props-control SECURITY DEFINER expire path.
 * Authorization binds to the canonical sha256 of this document.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { ControlRun } from '@/lib/historical/props-control-retention';
import { PROPS_CONTROL_BATCH_LIMIT, PROPS_CONTROL_HOT_WINDOW_DAYS } from '@/lib/historical/props-control-retention';
import { propsControlColdKey } from '@/lib/historical/props-control-metadata-archive';

export const PROPS_CONTROL_MANIFEST_SCHEMA = 'props-control-retention-manifest.v1' as const;

export type PropsControlRetentionManifest = {
  schema_version: typeof PROPS_CONTROL_MANIFEST_SCHEMA;
  scope: 'raw.player_prop_control';
  manifest_id: string;
  created_at: string;
  expires_at: string;
  hot_window_days: number;
  max_batch: '25';
  game_runs: Array<{
    pull_run_id: string;
    game_id: string;
    archive_key: string;
    completed_at: string;
    cold_key: string;
    cold_sha256: string;
  }>;
  orphan_pull_runs: string[];
  daily_attempts: string[];
};

export function canonicalPropsControlManifestJson(manifest: PropsControlRetentionManifest): string {
  return `${JSON.stringify(manifest)}\n`;
}

export function propsControlManifestSha256(manifest: PropsControlRetentionManifest): string {
  return createHash('sha256').update(canonicalPropsControlManifestJson(manifest)).digest('hex');
}

export function buildPropsControlRetentionManifest(input: {
  gameRuns: readonly ControlRun[];
  orphanPullRunIds: readonly string[];
  dailyAttemptDays: readonly string[];
  coldByPullGame: ReadonlyMap<string, { key: string; sha256: string }>;
  now?: Date;
  ttlMinutes?: number;
}): PropsControlRetentionManifest {
  if (input.gameRuns.length < 1 || input.gameRuns.length > PROPS_CONTROL_BATCH_LIMIT) {
    throw new Error('props control manifest game_runs batch limit exceeded');
  }
  if (input.orphanPullRunIds.length > PROPS_CONTROL_BATCH_LIMIT || input.dailyAttemptDays.length > PROPS_CONTROL_BATCH_LIMIT) {
    throw new Error('props control manifest side-batch limit exceeded');
  }
  const now = input.now ?? new Date();
  const ttl = input.ttlMinutes ?? 10;
  const game_runs = [...input.gameRuns]
    .map((run) => {
      if (!run.archiveKey || !run.completedAt) throw new Error('props control manifest run is incomplete');
      const cold = input.coldByPullGame.get(`${run.pullRunId}:${run.gameId}`);
      if (!cold) throw new Error('props control manifest missing cold archive evidence');
      return {
        pull_run_id: run.pullRunId,
        game_id: run.gameId,
        archive_key: run.archiveKey,
        completed_at: run.completedAt,
        cold_key: cold.key,
        cold_sha256: cold.sha256,
      };
    })
    .sort((a, b) => a.pull_run_id.localeCompare(b.pull_run_id) || a.game_id.localeCompare(b.game_id));
  return {
    schema_version: PROPS_CONTROL_MANIFEST_SCHEMA,
    scope: 'raw.player_prop_control',
    manifest_id: randomUUID(),
    created_at: now.toISOString(),
    expires_at: new Date(now.getTime() + ttl * 60_000).toISOString(),
    hot_window_days: PROPS_CONTROL_HOT_WINDOW_DAYS,
    max_batch: '25',
    game_runs,
    orphan_pull_runs: [...input.orphanPullRunIds].map(String).sort(),
    daily_attempts: [...input.dailyAttemptDays].map(String).sort(),
  };
}

export function coldKeyForRun(run: ControlRun): string {
  return propsControlColdKey(run);
}

export function propsControlSelectionSha256(input: {
  gameRuns: readonly ControlRun[];
  orphanPullRunIds: readonly string[];
  dailyAttemptDays: readonly string[];
}): string {
  const payload = {
    schema_version: 'props-control-retention-selection.v1',
    hot_window_days: PROPS_CONTROL_HOT_WINDOW_DAYS,
    max_batch: PROPS_CONTROL_BATCH_LIMIT,
    game_runs: [...input.gameRuns]
      .map((run) => ({
        pull_run_id: run.pullRunId,
        game_id: run.gameId,
        archive_key: run.archiveKey,
        completed_at: run.completedAt,
      }))
      .sort((a, b) => a.pull_run_id.localeCompare(b.pull_run_id) || a.game_id.localeCompare(b.game_id)),
    orphan_pull_runs: [...input.orphanPullRunIds].map(String).sort(),
    daily_attempts: [...input.dailyAttemptDays].map(String).sort(),
  };
  return createHash('sha256').update(`${JSON.stringify(payload)}\n`).digest('hex');
}

export function assertManifestAuthorization(env: NodeJS.ProcessEnv, selectionSha256: string): void {
  const expected = (env.PROPS_CONTROL_RETENTION_MANIFEST_SHA256 ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(expected)) {
    throw new Error('props control execute requires PROPS_CONTROL_RETENTION_MANIFEST_SHA256');
  }
  if (expected !== selectionSha256.toLowerCase()) {
    throw new Error('props control execute manifest authorization mismatch');
  }
}

/**
 * Manual canaries bind a static selection sha.
 * Scheduled execution generates its own bounded manifest and refuses a static sha.
 */
export function assertPropsControlExecuteAuthorization(
  env: NodeJS.ProcessEnv,
  selectionSha256: string,
): 'scheduled' | 'manual' {
  const scheduled = env.PROPS_CONTROL_RETENTION_SCHEDULED === 'authorized';
  if (scheduled) {
    if ((env.PROPS_CONTROL_RETENTION_MANIFEST_SHA256 ?? '').trim() !== '') {
      throw new Error('scheduled execution refuses a static manifest sha');
    }
    return 'scheduled';
  }
  assertManifestAuthorization(env, selectionSha256);
  return 'manual';
}
