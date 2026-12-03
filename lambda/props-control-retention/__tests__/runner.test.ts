import { describe, expect, it } from 'vitest';
import {
  assertNoExternalPropsControlManifest,
  propsControlRetentionLambdaMode,
  propsControlRetentionScheduled,
} from '../index';

describe('props control retention lambda mode', () => {
  it('defaults to disabled and keeps plan free of execute authorization', () => {
    expect(propsControlRetentionLambdaMode({})).toBe('disabled');
    expect(propsControlRetentionLambdaMode({
      PROPS_CONTROL_RETENTION: 'plan',
      PROPS_CONTROL_RETENTION_TARGET: 'production',
    })).toBe('plan');
    expect(propsControlRetentionLambdaMode({
      PROPS_CONTROL_RETENTION: 'plan',
      PROPS_CONTROL_RETENTION_TARGET: 'production',
      PROPS_CONTROL_RETENTION_EXECUTE: 'authorized',
    })).toBe('disabled');
    expect(propsControlRetentionLambdaMode({
      PROPS_CONTROL_RETENTION: 'execute',
      PROPS_CONTROL_RETENTION_TARGET: 'production',
      PROPS_CONTROL_RETENTION_EXECUTE: 'authorized',
    })).toBe('execute');
  });

  it('treats invalid scheduled flags as disabled and accepts authorized scheduled execute', () => {
    expect(propsControlRetentionLambdaMode({
      PROPS_CONTROL_RETENTION: 'plan',
      PROPS_CONTROL_RETENTION_TARGET: 'production',
      PROPS_CONTROL_RETENTION_SCHEDULED: 'yes',
    })).toBe('disabled');
    expect(propsControlRetentionScheduled({
      PROPS_CONTROL_RETENTION_SCHEDULED: 'authorized',
    })).toBe(true);
    expect(propsControlRetentionLambdaMode({
      PROPS_CONTROL_RETENTION: 'execute',
      PROPS_CONTROL_RETENTION_TARGET: 'production',
      PROPS_CONTROL_RETENTION_EXECUTE: 'authorized',
      PROPS_CONTROL_RETENTION_SCHEDULED: 'authorized',
    })).toBe('execute');
  });

  it('rejects externally supplied manifests on the lambda surface', () => {
    expect(() => assertNoExternalPropsControlManifest({ source: 'aws.scheduler' })).not.toThrow();
    expect(() => assertNoExternalPropsControlManifest({
      deletionManifest: { game_runs: [{ pull_run_id: '1' }] },
    })).toThrow(/external_manifest_rejected/);
  });
});
