/**
 * Props-owned live limiter profile. The shared Terraform default is 500ms / burst 5.
 * Odds (assertNormalLiveLimiter) enforces the same bounds: one request at a time, no retries,
 * and an interval from 2000ms (30 req/min, 5% of the 600 req/min plan limit) to 13000ms.
 * A props worker on the faster profile would refill the same DynamoDB token bucket.
 * These checks read the process env only. They do not apply the in-code 13000 default.
 */

export const PROPS_LIVE_LIMITER_PROFILE = {
  BDL_RATE_LIMIT_INTERVAL_MS: '13000',
  BDL_RATE_LIMIT_MAX_REQUESTS: '1',
  BDL_RATE_LIMIT_BURST: '1',
  BDL_RATE_LIMIT_MAX_RETRIES: '0',
} as const;

/** Keep equal to ODDS_LIVE_INTERVAL_MIN_MS / MAX_MS in odds-pre-game-snapshot/normal-path.ts. */
export const PROPS_LIVE_INTERVAL_MIN_MS = 2_000;
export const PROPS_LIVE_INTERVAL_MAX_MS = 13_000;

function intervalAllowed(raw: string): boolean {
  if (!/^\d+$/.test(raw)) return false;
  const ms = Number(raw);
  return ms >= PROPS_LIVE_INTERVAL_MIN_MS && ms <= PROPS_LIVE_INTERVAL_MAX_MS;
}

export class PropsLimiterError extends Error {
  readonly settings: string[];

  constructor(settings: string[]) {
    super(`props limiter refused: ${settings.join(', ')}`);
    this.name = 'PropsLimiterError';
    this.settings = settings;
  }
}

export function assertPropsLiveLimiter(env: Record<string, string | undefined>): void {
  const refused: string[] = [];
  for (const [key, expected] of Object.entries(PROPS_LIVE_LIMITER_PROFILE)) {
    const actual = env[key];
    const ok = key === 'BDL_RATE_LIMIT_INTERVAL_MS' ? intervalAllowed(actual ?? '') : actual === expected;
    if (!ok) refused.push(key);
  }
  if (refused.length > 0) throw new PropsLimiterError(refused);
}
