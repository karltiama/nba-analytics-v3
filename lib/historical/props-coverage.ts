/**
 * Coverage for one game, loaded from recorded attempts.
 * The caller does not get to omit a recorded attempt by leaving it out of the plan.
 * A later pull id does not erase a failed attempt. Only that same pull id, once archived, is recovered.
 */

export type AttemptCoverage = 'archived' | 'failed' | 'pending' | 'post_tip';

export type DatabaseAttempt = {
  pullRunId: string;
  coverage: AttemptCoverage;
};

export type CoverageLedger = {
  plannedPullIds: string[];
  recordedAttemptIds: string[];
  recoveredPullIds: string[];
  unrecoverableGapIds: string[];
  omittedFromCaller: string[];
  status: 'complete' | 'incomplete' | 'empty';
};

function sameSet(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false;
  const wanted = new Set(right);
  return left.every((id) => wanted.has(id));
}

export function evaluateOperatorCoverage(input: {
  databaseAttempts: DatabaseAttempt[];
  claimedPlan: string[];
  claimedPullIds: string[];
}): CoverageLedger {
  const recordedAttemptIds = input.databaseAttempts.map((attempt) => attempt.pullRunId);
  const plannedPullIds = input.databaseAttempts.filter((attempt) => attempt.coverage !== 'post_tip').map((attempt) => attempt.pullRunId);
  const recoveredPullIds = plannedPullIds.filter((id) => input.databaseAttempts.some((attempt) => attempt.pullRunId === id && attempt.coverage === 'archived'));
  const recovered = new Set(recoveredPullIds);
  const unrecoverableGapIds = plannedPullIds.filter((id) => !recovered.has(id));
  const omittedFromCaller = [...new Set([
    ...recordedAttemptIds.filter((id) => !input.claimedPullIds.includes(id)),
    ...plannedPullIds.filter((id) => !input.claimedPlan.includes(id)),
  ])];
  const callerMatches = sameSet(input.claimedPlan, plannedPullIds) && sameSet(input.claimedPullIds, recordedAttemptIds);
  let status: CoverageLedger['status'] = 'incomplete';
  if (callerMatches && plannedPullIds.length > 0 && unrecoverableGapIds.length === 0) status = 'complete';
  if (callerMatches && plannedPullIds.length === 0 && recordedAttemptIds.length > 0 && unrecoverableGapIds.length === 0) status = 'empty';
  return {
    plannedPullIds,
    recordedAttemptIds,
    recoveredPullIds,
    unrecoverableGapIds,
    omittedFromCaller,
    status,
  };
}

/** A successful retry of the same pull id replaces that attempt. A different id is another recorded attempt. */
export function recoverAttempt(attempts: DatabaseAttempt[], pullRunId: string): DatabaseAttempt[] {
  let found = false;
  const next = attempts.map((attempt) => {
    if (attempt.pullRunId !== pullRunId) return attempt;
    found = true;
    return { ...attempt, coverage: 'archived' as const };
  });
  if (!found) throw new Error('a retry names a pull that was not recorded');
  return next;
}
