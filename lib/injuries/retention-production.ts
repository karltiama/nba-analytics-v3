/**
 * Production authorization for BallDontLie raw injury archival + seven-day retention.
 * Plan never writes archives or deletes rows.
 * Archive export and expire require explicit authorization and an egress byte budget.
 */

export class InjuryRawRetentionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InjuryRawRetentionError';
  }
}

export const INJURY_RAW_RETENTION_PROJECT = 'mbubzxjglvhaxikdghqb';
export const INJURY_RAW_RETENTION_HOST = 'aws-1-us-east-2.pooler.supabase.com';
/** Session-mode pooler port for advisory locks. */
export const INJURY_RAW_RETENTION_PORT = 5432;
export const INJURY_RAW_RETENTION_DATABASE = 'postgres';
export const INJURY_RAW_RETENTION_ROLE = 'court_context_injury_raw_retention';
export const INJURY_RAW_RETENTION_USER = `${INJURY_RAW_RETENTION_ROLE}.${INJURY_RAW_RETENTION_PROJECT}`;
export const INJURY_RAW_RETENTION_BUCKET = 'nba-analytics-data-260029269390';
export const INJURY_RAW_RETENTION_LOCK_KEY = 874311;

export type InjuryRawRetentionMode = 'disabled' | 'plan' | 'execute';

/**
 * Execute requires:
 * - INJURY_RAW_RETENTION=execute
 * - INJURY_RAW_RETENTION_EXECUTE=authorized
 * - INJURY_RAW_RETENTION_TARGET=production
 * - INJURY_RAW_RETENTION_EGRESS_BUDGET_BYTES positive integer (fail-closed if missing)
 *
 * Archive object writes additionally require INJURY_RAW_RETENTION_ALLOW_EXPORT=authorized.
 * Expire requires a bound manifest sha (manual) or SCHEDULED=authorized after archives verify.
 */
export function injuryRawRetentionRunnerMode(
  env: NodeJS.ProcessEnv = process.env
): InjuryRawRetentionMode {
  if (
    env.INJURY_RAW_RETENTION === 'execute' &&
    env.INJURY_RAW_RETENTION_EXECUTE === 'authorized' &&
    env.INJURY_RAW_RETENTION_TARGET === 'production'
  ) {
    return 'execute';
  }
  if (env.INJURY_RAW_RETENTION_EXECUTE != null) return 'disabled';
  if (env.INJURY_RAW_RETENTION_SCHEDULED != null && env.INJURY_RAW_RETENTION_SCHEDULED !== 'authorized') {
    return 'disabled';
  }
  if (env.INJURY_RAW_RETENTION !== 'plan') return 'disabled';
  if (env.INJURY_RAW_RETENTION_TARGET !== 'production') return 'disabled';
  return 'plan';
}

export function injuryRawRetentionScheduled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.INJURY_RAW_RETENTION_SCHEDULED === 'authorized';
}

export function injuryRawExportAuthorized(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.INJURY_RAW_RETENTION_ALLOW_EXPORT === 'authorized';
}

export function resolveInjuryRawEgressBudgetBytes(
  env: NodeJS.ProcessEnv = process.env
): { ok: true; bytes: number } | { ok: false; reason: string } {
  const raw = env.INJURY_RAW_RETENTION_EGRESS_BUDGET_BYTES;
  if (raw == null || String(raw).trim() === '') {
    return { ok: false, reason: 'egress_budget_unavailable' };
  }
  const n = Number(String(raw).trim());
  if (!Number.isSafeInteger(n) || n < 1) {
    return { ok: false, reason: 'egress_budget_invalid' };
  }
  return { ok: true, bytes: n };
}

/** Reject invocation payloads that try to supply deletion candidates or export overrides. */
export function assertNoExternalInjuryRetentionManifest(event: unknown): void {
  if (event == null) return;
  if (typeof event !== 'object' || Array.isArray(event)) {
    throw new InjuryRawRetentionError('external_manifest_rejected');
  }
  const body = event as Record<string, unknown>;
  for (const key of [
    'manifest',
    'retentionManifest',
    'deletionManifest',
    'snapshotIds',
    'eligibleSnapshotIds',
    'manifestSha256',
    'selectionSha256',
    'INJURY_RAW_RETENTION_MANIFEST_SHA256',
    'exportOverride',
    'allowExport',
  ]) {
    if (Object.prototype.hasOwnProperty.call(body, key) && body[key] != null) {
      throw new InjuryRawRetentionError('external_manifest_rejected');
    }
  }
}

export function assertInjuryRawDatabaseIdentity(connectionString: string): {
  user: string;
  host: string;
  port: number;
} {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    throw new InjuryRawRetentionError('injury retention database URL is invalid');
  }
  const user = decodeURIComponent(url.username);
  const host = url.hostname;
  const port = Number(url.port || INJURY_RAW_RETENTION_PORT);
  if (host !== INJURY_RAW_RETENTION_HOST) {
    throw new InjuryRawRetentionError('injury retention host is not approved');
  }
  if (port !== INJURY_RAW_RETENTION_PORT) {
    throw new InjuryRawRetentionError('injury retention port is not approved');
  }
  if (url.pathname.replace(/^\//, '') !== INJURY_RAW_RETENTION_DATABASE) {
    throw new InjuryRawRetentionError('injury retention database is not approved');
  }
  if (user !== INJURY_RAW_RETENTION_USER && !user.startsWith(`${INJURY_RAW_RETENTION_ROLE}.`)) {
    throw new InjuryRawRetentionError('injury retention login is not the restricted retention identity');
  }
  if (!user.endsWith(`.${INJURY_RAW_RETENTION_PROJECT}`)) {
    throw new InjuryRawRetentionError('injury retention project is not approved');
  }
  return { user, host, port };
}

export async function assertInjuryRawSession(reader: {
  query(sql: string, params?: readonly unknown[]): Promise<{ rows: readonly Record<string, unknown>[] }>;
}): Promise<void> {
  const result = await reader.query('SELECT current_user AS current_user');
  const current = String(result.rows[0]?.current_user ?? '');
  if (current !== INJURY_RAW_RETENTION_ROLE && !current.startsWith(INJURY_RAW_RETENTION_ROLE)) {
    throw new InjuryRawRetentionError('injury retention session identity mismatch');
  }
}
