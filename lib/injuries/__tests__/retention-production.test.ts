import { describe, expect, it } from 'vitest';
import {
  assertNoExternalInjuryRetentionManifest,
  injuryRawExportAuthorized,
  injuryRawRetentionRunnerMode,
  resolveInjuryRawEgressBudgetBytes,
} from '@/lib/injuries/retention-production';
import {
  buildInjuryRawRetentionManifest,
  injuryRawManifestSha256,
  injuryRawSelectionSha256,
} from '@/lib/injuries/retention-manifest';
import {
  assertInjuryArchiveBudget,
  createInjuryArchiveBudgetState,
  INJURY_RAW_ARCHIVE_MAX_ROWS_PER_INVOCATION,
} from '@/lib/injuries/raw-archive-budget';

describe('injury raw retention production gates', () => {
  it('defaults to disabled without plan/execute posture', () => {
    expect(injuryRawRetentionRunnerMode({})).toBe('disabled');
  });

  it('enters plan mode only with exact plan + production target', () => {
    expect(
      injuryRawRetentionRunnerMode({
        INJURY_RAW_RETENTION: 'plan',
        INJURY_RAW_RETENTION_TARGET: 'production',
      })
    ).toBe('plan');
  });

  it('refuses execute when EXECUTE is present without full authorization set', () => {
    expect(
      injuryRawRetentionRunnerMode({
        INJURY_RAW_RETENTION: 'plan',
        INJURY_RAW_RETENTION_TARGET: 'production',
        INJURY_RAW_RETENTION_EXECUTE: 'nope',
      })
    ).toBe('disabled');
  });

  it('requires egress budget for execute exports', () => {
    expect(resolveInjuryRawEgressBudgetBytes({}).ok).toBe(false);
    expect(
      resolveInjuryRawEgressBudgetBytes({ INJURY_RAW_RETENTION_EGRESS_BUDGET_BYTES: '0' }).ok
    ).toBe(false);
    expect(
      resolveInjuryRawEgressBudgetBytes({ INJURY_RAW_RETENTION_EGRESS_BUDGET_BYTES: '1500000' })
    ).toEqual({ ok: true, bytes: 1_500_000 });
  });

  it('keeps export authorization fail-closed', () => {
    expect(injuryRawExportAuthorized({})).toBe(false);
    expect(injuryRawExportAuthorized({ INJURY_RAW_RETENTION_ALLOW_EXPORT: 'authorized' })).toBe(true);
  });

  it('rejects external manifests on the invocation event', () => {
    expect(() => assertNoExternalInjuryRetentionManifest({ snapshotIds: [1] })).toThrow(
      /external_manifest_rejected/
    );
    expect(() => assertNoExternalInjuryRetentionManifest(undefined)).not.toThrow();
  });
});

describe('injury raw retention manifests and budgets', () => {
  it('hashes selection and manifest stably', () => {
    const items = [
      {
        snapshotId: 2,
        pullRunId: 9,
        createdAt: '2026-01-01T00:00:00.000Z',
        archiveSeason: 2025,
        archivePartition: '2026-01-01',
        archiveKey: 'raw/.../dt=2026-01-01/data.jsonl',
        archiveSha256: 'abc',
      },
      {
        snapshotId: 1,
        pullRunId: 8,
        createdAt: '2026-01-01T00:00:00.000Z',
        archiveSeason: 2025,
        archivePartition: '2026-01-01',
        archiveKey: 'raw/.../dt=2026-01-01/data.jsonl',
        archiveSha256: 'abc',
      },
    ];
    const manifest = buildInjuryRawRetentionManifest({
      manifestId: '11111111-1111-1111-1111-111111111111',
      createdAt: new Date('2026-12-03T12:00:00.000Z'),
      items,
    });
    expect(manifest.items[0].snapshotId).toBe(1);
    expect(injuryRawSelectionSha256([2, 1])).toBe(injuryRawSelectionSha256([1, 2]));
    expect(injuryRawManifestSha256(manifest)).toMatch(/^[a-f0-9]{64}$/);
  });

  it('enforces per-invocation row budget', () => {
    const state = createInjuryArchiveBudgetState(1_000);
    const ok = assertInjuryArchiveBudget(state, { rows: 10 }, 1_100);
    expect(ok.ok).toBe(true);
    const over = assertInjuryArchiveBudget(
      state,
      { rows: INJURY_RAW_ARCHIVE_MAX_ROWS_PER_INVOCATION + 1 },
      1_100
    );
    expect(over).toEqual({ ok: false, reason: 'row_budget_exhausted' });
  });
});
