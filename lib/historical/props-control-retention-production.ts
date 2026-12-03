/**
 * Production authorization for props control retention.
 * Plan never deletes and never writes cold metadata.
 * Execute requires an explicit authorization flag that plan-mode deploys omit.
 */
export class PropsControlRetentionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PropsControlRetentionError';
  }
}

export const PROPS_CONTROL_RETENTION_PROJECT = 'mbubzxjglvhaxikdghqb';
export const PROPS_CONTROL_RETENTION_HOST = 'aws-1-us-east-2.pooler.supabase.com';
/** Session-mode pooler port. Required for session advisory lock 874211. */
export const PROPS_CONTROL_RETENTION_PORT = 5432;
export const PROPS_CONTROL_RETENTION_TRANSACTION_PORT = 6543;
export const PROPS_CONTROL_RETENTION_DATABASE = 'postgres';
export const PROPS_CONTROL_RETENTION_ROLE = 'court_context_props_control_retention';
export const PROPS_CONTROL_RETENTION_USER = `court_context_props_control_retention.${PROPS_CONTROL_RETENTION_PROJECT}`;
export const PROPS_CONTROL_RETENTION_BUCKET = 'nba-analytics-data-260029269390';
export const PROPS_CONTROL_COLD_PREFIX = 'ops-ledger/version=props-control-cold.v1/';
export const PROPS_CONTROL_LOCK_KEY = 874211;
/** Soft deadline under the 60s Lambda timeout for scheduled/manual execute. */
export const PROPS_CONTROL_RETENTION_DEADLINE_MS = 50_000;

export function propsControlRetentionScheduled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PROPS_CONTROL_RETENTION_SCHEDULED === 'authorized';
}

export function propsControlRunnerMode(env: NodeJS.ProcessEnv = process.env): 'disabled' | 'plan' | 'execute' {
  if (
    env.PROPS_CONTROL_RETENTION === 'execute'
    && env.PROPS_CONTROL_RETENTION_EXECUTE === 'authorized'
    && env.PROPS_CONTROL_RETENTION_TARGET === 'production'
  ) {
    return 'execute';
  }
  if (env.PROPS_CONTROL_RETENTION_EXECUTE != null) return 'disabled';
  if (env.PROPS_CONTROL_RETENTION_SCHEDULED != null && env.PROPS_CONTROL_RETENTION_SCHEDULED !== 'authorized') {
    return 'disabled';
  }
  if (env.PROPS_CONTROL_RETENTION !== 'plan') return 'disabled';
  if (env.PROPS_CONTROL_RETENTION_TARGET !== 'production') return 'disabled';
  return 'plan';
}

/** Reject invocation payloads that try to supply deletion candidates. */
export function assertNoExternalPropsControlManifest(event: unknown): void {
  if (event == null) return;
  if (typeof event !== 'object' || Array.isArray(event)) {
    throw new PropsControlRetentionError('external_manifest_rejected');
  }
  const body = event as Record<string, unknown>;
  for (const key of [
    'manifest',
    'retentionManifest',
    'deletionManifest',
    'gameRuns',
    'eligibleRuns',
    'orphanPullRunIds',
    'dailyAttemptDays',
    'manifestSha256',
    'selectionSha256',
    'PROPS_CONTROL_RETENTION_MANIFEST_SHA256',
  ]) {
    if (Object.prototype.hasOwnProperty.call(body, key) && body[key] != null) {
      throw new PropsControlRetentionError('external_manifest_rejected');
    }
  }
}

export function assertPropsControlDatabaseIdentity(connectionString: string): { user: string; host: string; port: number } {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    throw new PropsControlRetentionError('props control database URL is invalid');
  }
  const user = decodeURIComponent(url.username);
  const host = url.hostname;
  const port = Number(url.port || PROPS_CONTROL_RETENTION_PORT);
  if (host !== PROPS_CONTROL_RETENTION_HOST) throw new PropsControlRetentionError('props control host is not approved');
  if (port !== PROPS_CONTROL_RETENTION_PORT) throw new PropsControlRetentionError('props control port is not approved');
  if (url.pathname.replace(/^\//, '') !== PROPS_CONTROL_RETENTION_DATABASE) {
    throw new PropsControlRetentionError('props control database is not approved');
  }
  if (user !== PROPS_CONTROL_RETENTION_USER && !user.startsWith(`${PROPS_CONTROL_RETENTION_ROLE}.`)) {
    throw new PropsControlRetentionError('props control login is not the restricted retention identity');
  }
  if (!user.endsWith(`.${PROPS_CONTROL_RETENTION_PROJECT}`)) {
    throw new PropsControlRetentionError('props control project is not approved');
  }
  return { user, host, port };
}

export async function assertPropsControlSession(reader: {
  query(sql: string, params?: readonly unknown[]): Promise<{ rows: readonly Record<string, unknown>[] }>;
}): Promise<void> {
  const result = await reader.query('SELECT current_user AS current_user');
  if (result.rows[0]?.current_user !== PROPS_CONTROL_RETENTION_ROLE) {
    throw new PropsControlRetentionError('props control session is not the restricted retention identity');
  }
}
