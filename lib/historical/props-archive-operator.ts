/**
 * One named game, isolated target only.
 * `--target production` is refused. An environment flag cannot authorize it.
 * The command plans, archives, or verifies. It does not accept every game.
 */

import { PropsArchiveError, assertIsolatedPropsBucket, type PropsObjectStore } from '@/lib/historical/props-observation-archive';
import { evaluateOperatorCoverage, type CoverageLedger, type DatabaseAttempt } from '@/lib/historical/props-coverage';
import {
  publishRestoration,
  readConsistentSource,
  readRestoration,
  type RestorationPointer,
} from '@/lib/historical/props-source-archive';
import { restorationChecksum, type SourceRestorationArtifact } from '@/lib/historical/props-source-restoration';
import { STORAGE_IT_PG_HOST } from '@/lib/acquisition/storage-it';
import type { ClientBase } from 'pg';

export type ArchiveMode = 'plan' | 'execute' | 'verify';

export type ArchiveCommand = {
  target: string;
  gameId: string;
  mode: ArchiveMode;
  authorizationPath: string | null;
  credentialsPath: string | null;
};

export type OperatorResult = {
  mode: ArchiveMode;
  gameId: string;
  target: 'isolated';
  writes: boolean;
  snapshotCount: number;
  closingCount: number;
  firstSeenCount: number;
  snapshotChecksum: string;
  closingChecksum: string;
  firstSeenChecksum: string;
  checksum: string;
  logicalBytes: number | null;
  compressedBytes: number | null;
  pointerStatus: 'absent' | 'created' | 'idempotent' | 'verified' | 'source_changed';
  coverageComplete: boolean;
  coverage: CoverageLedger | null;
  provenance: 'relational_copy';
  sourceCoverage: 'unavailable';
};

export function parseArchiveArgs(argv: string[]): ArchiveCommand {
  let target = '';
  let gameId = '';
  let mode: ArchiveMode | null = null;
  let authorizationPath: string | null = null;
  let credentialsPath: string | null = null;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--plan' || arg === '--execute' || arg === '--verify') {
      if (mode) throw new PropsArchiveError('not_covered', 'archival command accepts one mode');
      mode = arg.slice(2) as ArchiveMode;
      continue;
    }
    if (arg === '--target') {
      target = argv[index + 1] ?? '';
      index += 1;
      continue;
    }
    if (arg === '--game') {
      if (gameId) throw new PropsArchiveError('not_covered', 'archival command accepts one game');
      gameId = argv[index + 1] ?? '';
      index += 1;
      continue;
    }
    if (arg === '--authorization') {
      if (authorizationPath) throw new PropsArchiveError('not_covered', 'archival command accepts one authorization');
      authorizationPath = argv[index + 1] ?? '';
      index += 1;
      continue;
    }
    if (arg === '--credentials') {
      if (credentialsPath) throw new PropsArchiveError('not_covered', 'archival command accepts one credential file');
      credentialsPath = argv[index + 1] ?? '';
      index += 1;
      continue;
    }
    throw new PropsArchiveError('not_covered', 'archival command received an unknown argument');
  }
  if (!mode) throw new PropsArchiveError('not_covered', 'archival command requires a mode');
  if (gameId === '*' || gameId === 'all') throw new PropsArchiveError('not_covered', 'archival command refuses an all-games export');
  if (!/^[0-9]+$/.test(gameId)) throw new PropsArchiveError('not_covered', 'archival command requires one numeric game id');
  if (!target) throw new PropsArchiveError('not_covered', 'archival command requires a target');
  if (target === 'canary' && gameId !== '21717922') throw new PropsArchiveError('not_covered', 'canary archival accepts only game 21717922');
  if (target !== 'canary' && (authorizationPath || credentialsPath)) throw new PropsArchiveError('not_covered', 'production archival is not authorized');
  if (target === 'canary' && mode === 'plan' && (authorizationPath || credentialsPath)) throw new PropsArchiveError('not_covered', 'canary plan does not accept write credentials');
  if (target === 'canary' && mode !== 'plan' && (!authorizationPath || !credentialsPath)) throw new PropsArchiveError('not_covered', 'canary execution requires the reviewed authorization');
  return { target, gameId, mode, authorizationPath, credentialsPath };
}

export function authorizeArchiveTarget(input: { target: string; bucket: string; host: string }): 'isolated' {
  if (input.target !== 'isolated') throw new PropsArchiveError('not_covered', 'production archival is not authorized');
  assertIsolatedPropsBucket(input.bucket);
  if (input.host !== STORAGE_IT_PG_HOST) throw new PropsArchiveError('not_covered', 'production archival is not authorized');
  return 'isolated';
}

/** Checked only after a separate authorization exists. This function does not enable production. */
export function assertReviewedCanaryPlan(input: { planChecksum: string; liveChecksum: string; expiresAt: string; now: string }): void {
  if (input.now >= input.expiresAt) throw new PropsArchiveError('not_covered', 'canary authorization has expired');
  if (input.liveChecksum !== input.planChecksum) throw new PropsArchiveError('conflict', 'source checksum differs from the reviewed plan');
}

export function resultFromArtifact(
  mode: ArchiveMode,
  artifact: SourceRestorationArtifact,
  extra: Partial<OperatorResult> & Pick<OperatorResult, 'writes' | 'pointerStatus' | 'coverageComplete' | 'coverage'>
): OperatorResult {
  return {
    mode,
    gameId: artifact.gameId,
    target: 'isolated',
    writes: extra.writes,
    snapshotCount: artifact.snapshots.rowCount,
    closingCount: artifact.closing.rowCount,
    firstSeenCount: artifact.firstSeen.rowCount,
    snapshotChecksum: artifact.snapshots.checksum,
    closingChecksum: artifact.closing.checksum,
    firstSeenChecksum: artifact.firstSeen.checksum,
    checksum: restorationChecksum(artifact),
    logicalBytes: extra.logicalBytes ?? null,
    compressedBytes: extra.compressedBytes ?? null,
    pointerStatus: extra.pointerStatus,
    coverageComplete: extra.coverageComplete,
    coverage: extra.coverage,
    provenance: 'relational_copy',
    sourceCoverage: 'unavailable',
  };
}

export async function runArchiveOperation(input: {
  command: ArchiveCommand;
  bucket: string;
  host: string;
  client: ClientBase;
  store: PropsObjectStore;
  attempts: DatabaseAttempt[];
  claimedPlan: string[];
  claimedPullIds: string[];
  relations?: { snapshotRelation?: string; closingRelation?: string; firstSeenRelation?: string };
}): Promise<OperatorResult> {
  authorizeArchiveTarget({ target: input.command.target, bucket: input.bucket, host: input.host });
  const coverage = evaluateOperatorCoverage({
    databaseAttempts: input.attempts,
    claimedPlan: input.claimedPlan,
    claimedPullIds: input.claimedPullIds,
  });
  const coverageComplete = coverage.status === 'complete';
  if (input.command.mode === 'verify') {
    const published = await readRestoration(input.store, input.command.gameId);
    const fresh = await readConsistentSource(input.client, { gameId: input.command.gameId, ...input.relations });
    const same = restorationChecksum(fresh) === published.pointer.checksum;
    return resultFromArtifact(input.command.mode, published.artifact, {
      writes: false,
      pointerStatus: same ? 'verified' : 'source_changed',
      coverageComplete: published.pointer.coverageComplete,
      coverage,
      logicalBytes: null,
      compressedBytes: null,
    });
  }
  const artifact = await readConsistentSource(input.client, { gameId: input.command.gameId, ...input.relations });
  if (input.command.mode === 'plan') {
    return resultFromArtifact('plan', artifact, {
      writes: false,
      pointerStatus: 'absent',
      coverageComplete,
      coverage,
    });
  }
  const published = await publishRestoration(input.store, artifact, { coverageComplete });
  return resultFromArtifact('execute', artifact, {
    writes: true,
    pointerStatus: published.status,
    coverageComplete,
    coverage,
    logicalBytes: published.logicalBytes,
    compressedBytes: published.compressedBytes,
  });
}

export function pointerClaimsComplete(pointer: RestorationPointer): boolean {
  return pointer.coverageComplete === true && pointer.provenance === 'relational_copy';
}
