import { describe, expect, it } from 'vitest';
import {
  assertNormalLiveLimiter,
  ODDS_LIVE_INTERVAL_MAX_MS,
  ODDS_LIVE_INTERVAL_MIN_MS,
} from '../../lambda/odds-pre-game-snapshot/normal-path';
import {
  assertPropsLiveLimiter,
  PROPS_LIVE_INTERVAL_MAX_MS,
  PROPS_LIVE_INTERVAL_MIN_MS,
  PROPS_LIVE_LIMITER_PROFILE,
} from '../../lambda/player-props-snapshot/src/limiter-guard';

const safe = { ...PROPS_LIVE_LIMITER_PROFILE };

/** Terraform can set one interval for both callers, so both guards must accept the same values. */
describe('odds and props live limiter guards agree', () => {
  it('uses the same interval bounds', () => {
    expect([PROPS_LIVE_INTERVAL_MIN_MS, PROPS_LIVE_INTERVAL_MAX_MS]).toEqual([2_000, 13_000]);
    expect([ODDS_LIVE_INTERVAL_MIN_MS, ODDS_LIVE_INTERVAL_MAX_MS]).toEqual([2_000, 13_000]);
  });

  it.each(['2000', '5000', '13000'])('both accept a %sms interval', (interval) => {
    const env = { ...safe, BDL_RATE_LIMIT_INTERVAL_MS: interval };
    expect(() => assertPropsLiveLimiter(env)).not.toThrow();
    expect(() => assertNormalLiveLimiter(env)).not.toThrow();
  });

  it.each(['', '0', '500', '1999', '13001', '2000.5', '2e3', '-2000', ' 2000', 'fast'])(
    'both refuse interval %j',
    (interval) => {
      const env = { ...safe, BDL_RATE_LIMIT_INTERVAL_MS: interval };
      expect(() => assertPropsLiveLimiter(env)).toThrow(/INTERVAL_MS/);
      expect(() => assertNormalLiveLimiter(env)).toThrow(/INTERVAL_MS/);
    }
  );

  it.each(['BDL_RATE_LIMIT_MAX_REQUESTS', 'BDL_RATE_LIMIT_BURST', 'BDL_RATE_LIMIT_MAX_RETRIES'])(
    'both still refuse a different %s at the 2-second interval',
    (key) => {
      const env = { ...safe, BDL_RATE_LIMIT_INTERVAL_MS: '2000', [key]: '5' };
      expect(() => assertPropsLiveLimiter(env)).toThrow(key);
      expect(() => assertNormalLiveLimiter(env)).toThrow(key);
    }
  );
});
