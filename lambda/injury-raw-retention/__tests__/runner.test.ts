import { describe, expect, it } from 'vitest';
import {
  assertNoExternalInjuryRetentionManifest,
  injuryRawRetentionRunnerMode,
} from '@/lib/injuries/retention-production';
import { injuryRawRetentionLambdaMode } from '../index';

describe('injury-raw-retention lambda mode', () => {
  it('mirrors production runner mode', () => {
    expect(injuryRawRetentionLambdaMode({})).toBe('disabled');
    expect(
      injuryRawRetentionLambdaMode({
        INJURY_RAW_RETENTION: 'plan',
        INJURY_RAW_RETENTION_TARGET: 'production',
      })
    ).toBe('plan');
    expect(injuryRawRetentionRunnerMode).toBeTypeOf('function');
  });

  it('rejects external manifests before handler work', () => {
    expect(() => assertNoExternalInjuryRetentionManifest({ deletionManifest: {} })).toThrow(
      /external_manifest_rejected/
    );
  });
});
