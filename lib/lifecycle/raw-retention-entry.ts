/**
 * Odds and injury retention entries.
 * Both call the existing prune jobs. Execute still has to pass that job's archive,
 * coverage, and destructive-env gates. Disabled and plan never delete.
 */
import type { Pool } from 'pg';
import { runPruneInjuriesJob, type RunPruneInjuriesInput } from '@/lib/prune/run-prune-injuries';
import { runPruneOddsJob, type RunPruneOddsInput } from '@/lib/prune/run-prune-odds';

export function rawRetentionMode(env: NodeJS.ProcessEnv | undefined, name: 'ODDS' | 'INJURY'): 'disabled' | 'plan' | 'execute' {
  const source = env ?? process.env;
  const requested = source[`${name}_RETENTION`];
  if (requested === 'plan') return 'plan';
  if (requested === 'execute' && source[`${name}_RETENTION_EXECUTE`] === 'authorized') return 'execute';
  return 'disabled';
}

export async function runOddsRetentionEntry(input: Omit<RunPruneOddsInput, 'dryRun'> & { env?: NodeJS.ProcessEnv }): Promise<{ status: string; expired: number }> {
  const mode = rawRetentionMode(input.env, 'ODDS');
  if (mode === 'disabled') return { status: 'disabled', expired: 0 };
  const result = await runPruneOddsJob({ ...input, dryRun: mode === 'plan' });
  const expired = Number(result.body.deleted ?? result.body.deletedRows ?? 0);
  return { status: mode === 'plan' ? 'planned' : result.httpStatus === 200 ? 'executed' : 'blocked', expired: Number.isFinite(expired) ? expired : 0 };
}

export async function runInjuryRetentionEntry(input: Omit<RunPruneInjuriesInput, 'dryRun'> & { env?: NodeJS.ProcessEnv }): Promise<{ status: string; expired: number }> {
  const mode = rawRetentionMode(input.env, 'INJURY');
  if (mode === 'disabled') return { status: 'disabled', expired: 0 };
  const result = await runPruneInjuriesJob({ ...input, dryRun: mode === 'plan' });
  const expired = Number(result.body.deleted ?? result.body.deletedRows ?? 0);
  return { status: mode === 'plan' ? 'planned' : result.httpStatus === 200 ? 'executed' : 'blocked', expired: Number.isFinite(expired) ? expired : 0 };
}

export type { Pool };
