import { describe, expect, it } from 'vitest';
import {
  buildPropsControlColdRecord,
  decodePropsControlColdRecord,
  encodePropsControlColdRecord,
  propsControlColdKey,
  type PropsControlColdStore,
} from '@/lib/historical/props-control-metadata-archive';
import {
  runPropsControlRetentionEntry,
} from '@/lib/historical/props-control-retention-entry';
import {
  assertPropsControlExecuteAuthorization,
  propsControlSelectionSha256,
} from '@/lib/historical/props-control-retention-manifest';
import {
  PROPS_CONTROL_RETENTION_HOST,
  PROPS_CONTROL_RETENTION_ROLE,
  PROPS_CONTROL_RETENTION_USER,
  assertNoExternalPropsControlManifest,
  assertPropsControlDatabaseIdentity,
  propsControlRetentionScheduled,
  propsControlRunnerMode,
} from '@/lib/historical/props-control-retention-production';
import type { PropsObjectStore } from '@/lib/historical/props-observation-archive';
import { researchPointerKey } from '@/lib/historical/props-research-archive';
import { restorationPointerKey } from '@/lib/historical/props-source-archive';

function memoryColdStore(): PropsControlColdStore & { objects: Map<string, Buffer>; puts: number } {
  const objects = new Map<string, Buffer>();
  return {
    objects,
    puts: 0,
    async putIfAbsent(key, body) {
      if (objects.has(key)) return 'exists';
      this.puts += 1;
      objects.set(key, body);
      return 'created';
    },
    async get(key) {
      return objects.get(key) ?? null;
    },
  };
}

function memoryHistorical(pointers: Record<string, string>): PropsObjectStore {
  return {
    async putIfAbsent() { return 'created'; },
    async putPointer() { return 'created'; },
    async get(key) {
      const body = pointers[key];
      return body ? { body: Buffer.from(body), etag: '"e"' } : null;
    },
    async locate(key) {
      return pointers[key] ? 'present' : 'missing';
    },
  };
}

const PROD_URL = `postgresql://${encodeURIComponent(PROPS_CONTROL_RETENTION_USER)}:secret@${PROPS_CONTROL_RETENTION_HOST}:5432/postgres`;

function queryStub(rows: Record<string, unknown>[] = []) {
  const calls: string[] = [];
  return {
    calls,
    query: async (sql: string) => {
      calls.push(sql);
      if (sql.includes('current_user')) return { rows: [{ current_user: PROPS_CONTROL_RETENTION_ROLE }] };
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
      if (sql.includes('pg_advisory_unlock')) return { rows: [{ unlocked: true }] };
      if (sql.includes('FROM analytics.games')) return { rows: [] };
      if (sql.includes('SELECT gr.pull_run_id')) return { rows };
      if (sql.includes('FROM raw.player_prop_pull_runs old')) return { rows: [] };
      if (sql.includes('FROM raw.player_prop_daily_attempts')) return { rows: [] };
      if (sql.includes('DELETE')) return { rows: [{ game_id: '10' }] };
      return { rows: [] };
    },
  };
}

describe('props control retention production entry', () => {
  it('stays disabled without plan/execute authorization', async () => {
    expect(propsControlRunnerMode({})).toBe('disabled');
    expect(propsControlRunnerMode({
      PROPS_CONTROL_RETENTION: 'execute',
      PROPS_CONTROL_RETENTION_TARGET: 'production',
    })).toBe('disabled');
    const result = await runPropsControlRetentionEntry({
      env: {},
      query: async () => ({ rows: [] }),
      skipLock: true,
    });
    expect(result.status).toBe('disabled');
    expect(result.mutations.database).toBe(0);
  });

  it('refuses unauthorized execute and plan-with-execute-flag', async () => {
    expect(propsControlRunnerMode({
      PROPS_CONTROL_RETENTION: 'plan',
      PROPS_CONTROL_RETENTION_TARGET: 'production',
      PROPS_CONTROL_RETENTION_EXECUTE: 'authorized',
    })).toBe('disabled');
    const refused = await runPropsControlRetentionEntry({
      env: {
        PROPS_CONTROL_RETENTION: 'execute',
        PROPS_CONTROL_RETENTION_TARGET: 'production',
      },
      query: async () => ({ rows: [] }),
      connectionString: PROD_URL,
      skipLock: true,
      skipSessionAssert: true,
    });
    expect(refused.status).toBe('disabled');
  });

  it('asserts restricted executor identity for production URLs', () => {
    expect(assertPropsControlDatabaseIdentity(PROD_URL).user).toBe(PROPS_CONTROL_RETENTION_USER);
    expect(() => assertPropsControlDatabaseIdentity(
      `postgresql://postgres.mbubzxjglvhaxikdghqb:x@${PROPS_CONTROL_RETENTION_HOST}:5432/postgres`,
    )).toThrow(/restricted retention identity/);
    expect(() => assertPropsControlDatabaseIdentity(
      `postgresql://${encodeURIComponent(PROPS_CONTROL_RETENTION_USER)}:x@${PROPS_CONTROL_RETENTION_HOST}:6543/postgres`,
    )).toThrow(/port is not approved/);
  });

  it('plans eligible restoration-owned runs without mutating', async () => {
    const stub = queryStub([{
      pull_run_id: '1',
      game_id: '10',
      status: 'success',
      archive_status: 'archived',
      archive_key: 'raw/source=balldontlie/league=nba/season=2026/entity=player_prop_snapshots/k.json.gz',
      completed_at: '2026-01-01T00:00:00.000Z',
    }]);
    const cold = memoryColdStore();
    const historical = memoryHistorical({
      [restorationPointerKey('10')]: JSON.stringify({ gameId: '10' }),
    });
    const planned = await runPropsControlRetentionEntry({
      env: {
        PROPS_CONTROL_RETENTION: 'plan',
        PROPS_CONTROL_RETENTION_TARGET: 'production',
      },
      connectionString: PROD_URL,
      query: stub.query,
      historicalStore: historical,
      coldStore: cold,
      getPullArchive: async () => Buffer.from('pull'),
      skipSessionAssert: true,
    });
    expect(planned.status).toBe('planned');
    expect(planned.eligible).toBe(1);
    expect(planned.mutations).toEqual({
      database: 0,
      metadataExpired: 0,
      archivesModified: 0,
      historicalPublicationsChanged: 0,
    });
    expect(cold.puts).toBe(0);
    expect(planned.manifest?.ownership[0]?.population).toBe('restoration');
    expect(planned.manifest?.expectedDeletionCounts.gameRuns).toBe(1);
    expect(planned.manifest?.sourceArchiveVerification[0]?.ok).toBe(true);
    expect(stub.calls.some((sql) => /delete/i.test(sql))).toBe(false);
  });

  it('preserves unfinalized and active games in plan', async () => {
    const stub = queryStub([{
      pull_run_id: '1',
      game_id: '11',
      status: 'success',
      archive_status: 'archived',
      archive_key: 'raw/x',
      completed_at: '2026-01-01T00:00:00.000Z',
    }]);
    const planned = await runPropsControlRetentionEntry({
      env: { PROPS_CONTROL_RETENTION: 'plan' },
      query: async (sql) => {
        if (sql.includes('FROM analytics.games')) return { rows: [{ game_id: '11' }] };
        return stub.query(sql);
      },
      historicallyPreservedGameIds: new Set(),
      skipLock: true,
    });
    expect(planned.status).toBe('planned');
    expect(planned.eligible).toBe(0);
    expect(planned.preservedReasons?.active_game ?? planned.manifest?.exclusionReasons.active_game).toBe(1);
  });

  it('archives then expires only after verified readback on authorized execute', async () => {
    const stub = queryStub([{
      pull_run_id: '2',
      game_id: '12',
      status: 'success',
      archive_status: 'archived',
      archive_key: 'raw/source=balldontlie/league=nba/season=2026/entity=player_prop_snapshots/ok.json.gz',
      completed_at: '2026-01-01T00:00:00.000Z',
    }]);
    const cold = memoryColdStore();
    const historical = memoryHistorical({
      [researchPointerKey('12')]: JSON.stringify({ gameId: '12' }),
    });
    const executed = await runPropsControlRetentionEntry({
      env: {
        PROPS_CONTROL_RETENTION: 'execute',
        PROPS_CONTROL_RETENTION_EXECUTE: 'authorized',
      },
      query: stub.query,
      historicalStore: historical,
      coldStore: cold,
      getPullArchive: async () => Buffer.from('pull'),
      skipLock: true,
    });
    expect(executed.status).toBe('executed');
    expect(executed.expired).toBeGreaterThanOrEqual(1);
    expect(cold.puts).toBe(1);
    const key = propsControlColdKey({
      pullRunId: '2',
      gameId: '12',
      status: 'success',
      archiveStatus: 'archived',
      archiveKey: 'raw/source=balldontlie/league=nba/season=2026/entity=player_prop_snapshots/ok.json.gz',
      completedAt: '2026-01-01T00:00:00.000Z',
    });
    const body = cold.objects.get(key);
    expect(body).toBeTruthy();
    const decoded = decodePropsControlColdRecord(body!);
    expect(decoded.pullRunId).toBe('2');
    expect(decoded.sha256).toBeTruthy();
  });

  it('blocks execute when pull archive verification fails before deletion', async () => {
    const stub = queryStub([{
      pull_run_id: '3',
      game_id: '13',
      status: 'success',
      archive_status: 'archived',
      archive_key: 'raw/source=balldontlie/league=nba/season=2026/entity=player_prop_snapshots/missing.json.gz',
      completed_at: '2026-01-01T00:00:00.000Z',
    }]);
    const cold = memoryColdStore();
    const blocked = await runPropsControlRetentionEntry({
      env: {
        PROPS_CONTROL_RETENTION: 'execute',
        PROPS_CONTROL_RETENTION_EXECUTE: 'authorized',
      },
      query: stub.query,
      historicallyPreservedGameIds: new Set(['13']),
      coldStore: cold,
      getPullArchive: async () => null,
      skipLock: true,
    });
    expect(blocked.status).toBe('blocked');
    expect(blocked.reason).toBe('missing_source_archive');
    expect(cold.puts).toBe(0);
    expect(stub.calls.some((sql) => /DELETE FROM raw.player_prop_game_runs/i.test(sql))).toBe(false);
  });

  it('reports overlap when the advisory lock is held', async () => {
    const overlap = await runPropsControlRetentionEntry({
      env: { PROPS_CONTROL_RETENTION: 'plan' },
      query: async (sql) => {
        if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: false }] };
        return { rows: [] };
      },
      historicallyPreservedGameIds: new Set(),
    });
    expect(overlap.status).toBe('overlap');
    expect(overlap.reason).toBe('advisory_lock');
  });

  it('refuses production execute without matching selection authorization', async () => {
    const stub = queryStub([{
      pull_run_id: '4',
      game_id: '14',
      status: 'success',
      archive_status: 'archived',
      archive_key: 'raw/source=balldontlie/league=nba/season=2026/entity=player_prop_snapshots/k.json.gz',
      completed_at: '2026-01-01T00:00:00.000Z',
    }]);
    const cold = memoryColdStore();
    const blocked = await runPropsControlRetentionEntry({
      env: {
        PROPS_CONTROL_RETENTION: 'execute',
        PROPS_CONTROL_RETENTION_EXECUTE: 'authorized',
        PROPS_CONTROL_RETENTION_TARGET: 'production',
        PROPS_CONTROL_RETENTION_MANIFEST_SHA256: '0'.repeat(64),
      },
      connectionString: PROD_URL,
      query: stub.query,
      historicallyPreservedGameIds: new Set(['14']),
      activeGameIds: new Set(),
      coldStore: cold,
      getPullArchive: async () => Buffer.from('pull'),
      skipSessionAssert: true,
      skipLock: true,
    });
    expect(blocked.status).toBe('blocked');
    expect(blocked.reason).toMatch(/manifest authorization mismatch/);
    expect(cold.puts).toBe(0);
  });

  it('builds create-only cold records with checksums', () => {
    const record = buildPropsControlColdRecord({
      pullRunId: '9',
      gameId: '99',
      status: 'success',
      archiveStatus: 'archived',
      archiveKey: 'k',
      completedAt: '2026-01-01T00:00:00.000Z',
    }, '2026-12-03T00:00:00.000Z');
    const roundTrip = decodePropsControlColdRecord(encodePropsControlColdRecord(record));
    expect(roundTrip.sha256).toBe(record.sha256);
    expect(roundTrip.gameId).toBe('99');
  });

  it('rejects externally supplied deletion manifests', () => {
    expect(() => assertNoExternalPropsControlManifest(undefined)).not.toThrow();
    expect(() => assertNoExternalPropsControlManifest({})).not.toThrow();
    expect(() => assertNoExternalPropsControlManifest({ source: 'aws.events' })).not.toThrow();
    expect(() => assertNoExternalPropsControlManifest({ manifest: { game_runs: [] } })).toThrow(/external_manifest_rejected/);
    expect(() => assertNoExternalPropsControlManifest({ eligibleRuns: [] })).toThrow(/external_manifest_rejected/);
    expect(() => assertNoExternalPropsControlManifest({ manifestSha256: 'a'.repeat(64) })).toThrow(/external_manifest_rejected/);
  });

  it('authorizes scheduled execute without a static sha and refuses a static sha when scheduled', () => {
    expect(propsControlRetentionScheduled({ PROPS_CONTROL_RETENTION_SCHEDULED: 'authorized' })).toBe(true);
    expect(assertPropsControlExecuteAuthorization({
      PROPS_CONTROL_RETENTION_SCHEDULED: 'authorized',
    }, 'a'.repeat(64))).toBe('scheduled');
    expect(() => assertPropsControlExecuteAuthorization({
      PROPS_CONTROL_RETENTION_SCHEDULED: 'authorized',
      PROPS_CONTROL_RETENTION_MANIFEST_SHA256: 'b'.repeat(64),
    }, 'a'.repeat(64))).toThrow(/refuses a static manifest sha/);
    const selection = propsControlSelectionSha256({
      gameRuns: [{
        pullRunId: '1',
        gameId: '10',
        status: 'success',
        archiveStatus: 'archived',
        archiveKey: 'raw/k',
        completedAt: '2026-01-01T00:00:00.000Z',
      }],
      orphanPullRunIds: [],
      dailyAttemptDays: [],
    });
    expect(assertPropsControlExecuteAuthorization({
      PROPS_CONTROL_RETENTION_MANIFEST_SHA256: selection,
    }, selection)).toBe('manual');
  });

  it('runs scheduled production execute with an internally generated manifest', async () => {
    const run = {
      pull_run_id: '5',
      game_id: '15',
      status: 'success',
      archive_status: 'archived',
      archive_key: 'raw/source=balldontlie/league=nba/season=2026/entity=player_prop_snapshots/sched.json.gz',
      completed_at: '2026-01-01T00:00:00.000Z',
    };
    const stub = queryStub([run]);
    const original = stub.query;
    stub.query = async (sql: string, params?: readonly unknown[]) => {
      if (sql.includes('expire_props_control_retention')) {
        return {
          rows: [{
            result: {
              deleted_game_runs: 1,
              deleted_orphan_pull_runs: 0,
              deleted_daily_attempts: 0,
            },
          }],
        };
      }
      return original(sql, params);
    };
    const cold = memoryColdStore();
    const executed = await runPropsControlRetentionEntry({
      env: {
        PROPS_CONTROL_RETENTION: 'execute',
        PROPS_CONTROL_RETENTION_EXECUTE: 'authorized',
        PROPS_CONTROL_RETENTION_TARGET: 'production',
        PROPS_CONTROL_RETENTION_SCHEDULED: 'authorized',
      },
      connectionString: PROD_URL,
      query: stub.query,
      historicallyPreservedGameIds: new Set(['15']),
      activeGameIds: new Set(),
      coldStore: cold,
      getPullArchive: async () => Buffer.from('pull'),
      skipSessionAssert: true,
      skipLock: true,
    });
    expect(executed.status).toBe('executed');
    expect(executed.authorization).toBe('scheduled');
    expect(executed.outcome).toBe('expired');
    expect(executed.deletedGameRuns).toBe(1);
    expect(cold.puts).toBe(1);
    expect(executed.retentionManifest?.game_runs).toHaveLength(1);
  });

  it('refuses scheduled execute when a static manifest sha is also present', async () => {
    const stub = queryStub([{
      pull_run_id: '6',
      game_id: '16',
      status: 'success',
      archive_status: 'archived',
      archive_key: 'raw/source=balldontlie/league=nba/season=2026/entity=player_prop_snapshots/k.json.gz',
      completed_at: '2026-01-01T00:00:00.000Z',
    }]);
    const cold = memoryColdStore();
    const blocked = await runPropsControlRetentionEntry({
      env: {
        PROPS_CONTROL_RETENTION: 'execute',
        PROPS_CONTROL_RETENTION_EXECUTE: 'authorized',
        PROPS_CONTROL_RETENTION_TARGET: 'production',
        PROPS_CONTROL_RETENTION_SCHEDULED: 'authorized',
        PROPS_CONTROL_RETENTION_MANIFEST_SHA256: 'c'.repeat(64),
      },
      connectionString: PROD_URL,
      query: stub.query,
      historicallyPreservedGameIds: new Set(['16']),
      activeGameIds: new Set(),
      coldStore: cold,
      getPullArchive: async () => Buffer.from('pull'),
      skipSessionAssert: true,
      skipLock: true,
    });
    expect(blocked.status).toBe('blocked');
    expect(blocked.outcome).toBe('unauthorized');
    expect(cold.puts).toBe(0);
  });

  it('exhausts the soft deadline before cold archive and skips deletion', async () => {
    const stub = queryStub([{
      pull_run_id: '7',
      game_id: '17',
      status: 'success',
      archive_status: 'archived',
      archive_key: 'raw/source=balldontlie/league=nba/season=2026/entity=player_prop_snapshots/k.json.gz',
      completed_at: '2026-01-01T00:00:00.000Z',
    }]);
    const cold = memoryColdStore();
    const blocked = await runPropsControlRetentionEntry({
      env: {
        PROPS_CONTROL_RETENTION: 'execute',
        PROPS_CONTROL_RETENTION_EXECUTE: 'authorized',
        PROPS_CONTROL_RETENTION_TARGET: 'production',
        PROPS_CONTROL_RETENTION_SCHEDULED: 'authorized',
      },
      connectionString: PROD_URL,
      query: stub.query,
      historicallyPreservedGameIds: new Set(['17']),
      activeGameIds: new Set(),
      coldStore: cold,
      getPullArchive: async () => Buffer.from('pull'),
      skipSessionAssert: true,
      skipLock: true,
      deadlineAt: Date.now() - 1,
    });
    expect(blocked.status).toBe('blocked');
    expect(blocked.outcome).toBe('deadline_exhausted');
    expect(cold.puts).toBe(0);
    expect(stub.calls.some((sql) => /expire_props_control_retention/i.test(sql))).toBe(false);
  });

  it('unlocks the advisory lock after plan completes', async () => {
    const stub = queryStub([]);
    await runPropsControlRetentionEntry({
      env: {
        PROPS_CONTROL_RETENTION: 'plan',
        PROPS_CONTROL_RETENTION_TARGET: 'production',
      },
      connectionString: PROD_URL,
      query: stub.query,
      historicallyPreservedGameIds: new Set(),
      activeGameIds: new Set(),
      getPullArchive: async () => Buffer.from('x'),
      skipSessionAssert: true,
    });
    expect(stub.calls.some((sql) => sql.includes('pg_try_advisory_lock'))).toBe(true);
    expect(stub.calls.some((sql) => sql.includes('pg_advisory_unlock'))).toBe(true);
  });
});
