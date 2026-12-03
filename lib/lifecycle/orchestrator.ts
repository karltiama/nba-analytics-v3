/**
 * Separate retention stages. A failed archive or verification stage does not expire rows.
 * Each stage keeps its own deletion path. Defaults are disabled.
 * Acquisition retention stays on its own Lambda; this orchestrator is for composing
 * props-control / odds / injury stages without sharing delete transactions.
 */
export type LifecycleStageResult = {
  stage: string;
  status: string;
  expired: number;
  reason?: string;
};

export async function runLifecycleInvocation(input: {
  env?: NodeJS.ProcessEnv;
  stages: Array<{
    name: string;
    archive?: () => Promise<{ ok: boolean; reason?: string }>;
    expire?: () => Promise<{ status: string; expired: number; reason?: string }>;
  }>;
  deadlineMs?: number;
}): Promise<{ status: 'disabled' | 'completed' | 'stopped'; results: LifecycleStageResult[] }> {
  if (input.env?.LIFECYCLE_ORCHESTRATOR !== 'enabled') return { status: 'disabled', results: [] };
  const started = Date.now();
  const deadline = input.deadlineMs ?? 20_000;
  const results: LifecycleStageResult[] = [];
  for (const stage of input.stages) {
    if (Date.now() - started > deadline) {
      results.push({ stage: stage.name, status: 'stopped', expired: 0, reason: 'runtime_budget' });
      return { status: 'stopped', results };
    }
    if (stage.archive) {
      const archived = await stage.archive();
      if (!archived.ok) {
        results.push({ stage: stage.name, status: 'blocked', expired: 0, reason: archived.reason ?? 'archive_failed' });
        continue;
      }
    }
    if (!stage.expire) {
      results.push({ stage: stage.name, status: 'archived', expired: 0 });
      continue;
    }
    const expired = await stage.expire();
    results.push({ stage: stage.name, status: expired.status, expired: expired.expired, reason: expired.reason });
  }
  return { status: 'completed', results };
}
