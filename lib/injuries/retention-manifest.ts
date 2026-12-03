import { createHash } from 'node:crypto';
import { INJURY_RAW_EXPIRE_MAX_ROWS } from '@/lib/injuries/raw-archive-budget';
import { DEFAULT_INJURY_RAW_RETENTION_DAYS } from '@/lib/injuries/retention';

export const INJURY_RAW_RETENTION_MANIFEST_SCHEMA = 'injury-raw-retention-manifest.v1';

export type InjuryRawExpireItem = {
  snapshotId: number;
  pullRunId: number;
  createdAt: string;
  archiveSeason: number;
  archivePartition: string;
  archiveKey: string;
  archiveSha256: string;
};

export type InjuryRawRetentionManifest = {
  schema_version: typeof INJURY_RAW_RETENTION_MANIFEST_SCHEMA;
  scope: 'raw.player_injuries';
  manifest_id: string;
  created_at: string;
  expires_at: string;
  retention_days: number;
  max_batch: string;
  items: InjuryRawExpireItem[];
};

export function buildInjuryRawRetentionManifest(input: {
  manifestId: string;
  createdAt: Date;
  items: InjuryRawExpireItem[];
  retentionDays?: number;
  ttlMs?: number;
}): InjuryRawRetentionManifest {
  const retentionDays = input.retentionDays ?? DEFAULT_INJURY_RAW_RETENTION_DAYS;
  const ttlMs = input.ttlMs ?? 15 * 60 * 1000;
  if (input.items.length < 1 || input.items.length > INJURY_RAW_EXPIRE_MAX_ROWS) {
    throw new Error('injury_raw_manifest_batch_limit');
  }
  const sorted = [...input.items].sort((a, b) => a.snapshotId - b.snapshotId);
  return {
    schema_version: INJURY_RAW_RETENTION_MANIFEST_SCHEMA,
    scope: 'raw.player_injuries',
    manifest_id: input.manifestId,
    created_at: input.createdAt.toISOString(),
    expires_at: new Date(input.createdAt.getTime() + ttlMs).toISOString(),
    retention_days: retentionDays,
    max_batch: String(INJURY_RAW_EXPIRE_MAX_ROWS),
    items: sorted,
  };
}

export function injuryRawSelectionSha256(snapshotIds: readonly number[]): string {
  const body = [...snapshotIds].sort((a, b) => a - b).join(',');
  return createHash('sha256').update(body, 'utf8').digest('hex');
}

export function injuryRawManifestSha256(manifest: InjuryRawRetentionManifest): string {
  const canonical = JSON.stringify({
    schema_version: manifest.schema_version,
    scope: manifest.scope,
    retention_days: manifest.retention_days,
    max_batch: manifest.max_batch,
    items: manifest.items.map((item) => ({
      snapshotId: item.snapshotId,
      pullRunId: item.pullRunId,
      createdAt: item.createdAt,
      archiveSeason: item.archiveSeason,
      archivePartition: item.archivePartition,
      archiveKey: item.archiveKey,
      archiveSha256: item.archiveSha256,
    })),
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export function assertInjuryRawExecuteAuthorization(input: {
  env: NodeJS.ProcessEnv;
  selectionSha256: string;
  scheduled: boolean;
}): void {
  if (input.scheduled) return;
  const expected = (input.env.INJURY_RAW_RETENTION_MANIFEST_SHA256 ?? '').trim().toLowerCase();
  if (!expected || expected !== input.selectionSha256.toLowerCase()) {
    throw new Error('injury_raw_selection_auth_mismatch');
  }
}
