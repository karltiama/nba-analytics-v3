import { describe, expect, it } from 'vitest';
import { propsControlRetentionLambdaMode } from '../index';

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
});
