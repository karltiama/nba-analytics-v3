import { describe, expect, it, vi } from 'vitest';
import { runInjuryRawRetentionEntry } from '@/lib/injuries/retention-entry';
import type { InjuryArchiveObjectStore } from '@/lib/injuries/raw-archive-publish';

function mockPool(handlers: Record<string, unknown[]>) {
  return {
    query: vi.fn(async (sql: string) => {
      const key = Object.keys(handlers).find((k) => sql.includes(k));
      if (!key) return { rows: [] };
      return { rows: handlers[key] };
    }),
  } as unknown as import('pg').Pool;
}

function memoryStore(): InjuryArchiveObjectStore & { objects: Map<string, string> } {
  const objects = new Map<string, string>();
  return {
    objects,
    objectExists: async (key) => objects.has(key),
    getText: async (key) => objects.get(key) ?? null,
    getJson: async <T,>(key: string) => {
      const text = objects.get(key);
      return text ? (JSON.parse(text) as T) : null;
    },
    putNdjsonCreateOnly: async (key, body) => {
      if (objects.has(key)) return 'exists';
      objects.set(key, body);
      return 'written';
    },
    putJsonCreateOnly: async (key, body) => {
      if (objects.has(key)) return 'exists';
      objects.set(key, body);
      return 'written';
    },
    putJsonIfAbsentOrSame: async (key, body) => {
      if (!objects.has(key)) {
        objects.set(key, body);
        return 'written';
      }
      return 'exists';
    },
  };
}

describe('runInjuryRawRetentionEntry', () => {
  it('returns disabled when mode is disabled', async () => {
    const result = await runInjuryRawRetentionEntry({
      pool: mockPool({}),
      archiveStore: memoryStore(),
      archiveReader: { objectExists: async () => false, getJson: async () => null },
      rawPrefix: 'raw',
      env: {},
    });
    expect(result.status).toBe('disabled');
    expect(result.outcome).toBe('disabled');
  });

  it('plans without writing archives or deleting', async () => {
    const store = memoryStore();
    const pool = mockPool({
      'SELECT COUNT(*)::text AS count FROM raw.player_injuries': [{ count: '100' }],
      'SELECT COUNT(*)::text AS count\n     FROM raw.player_injuries\n     WHERE': [{ count: '80' }],
      'cutoff_et': [{ cutoff_et: '2026-11-26' }],
      'SELECT DISTINCT b.season': [{ season: '2025' }],
      'FROM eligible': [
        {
          season: '2025',
          partition: '2026-11-01',
          row_count: '80',
          avg_payload: '500',
        },
      ],
    });

    // countRawInjuriesEligible uses same table predicate — second COUNT query.
    (pool.query as ReturnType<typeof vi.fn>).mockImplementation(async (sql: string) => {
      if (sql.includes('cutoff_et')) return { rows: [{ cutoff_et: '2026-11-26' }] };
      if (sql.includes('SELECT DISTINCT b.season')) return { rows: [{ season: '2025' }] };
      if (sql.includes('FROM eligible')) {
        return {
          rows: [{ season: '2025', partition: '2026-11-01', row_count: '80', avg_payload: '500' }],
        };
      }
      if (sql.includes('count(DISTINCT provider_player_id)')) {
        return {
          rows: [{ eligible_rows: '80', eligible_players: '10', oldest: null, newest: null }],
        };
      }
      if (sql.includes('COUNT(*)') && sql.includes('INJURY') === false) {
        if (sql.includes("::date - $1::int")) return { rows: [{ count: '80' }] };
        return { rows: [{ count: '100' }] };
      }
      return { rows: [] };
    });

    const result = await runInjuryRawRetentionEntry({
      pool,
      archiveStore: store,
      archiveReader: { objectExists: async () => false, getJson: async () => null },
      rawPrefix: 'raw',
      env: {
        INJURY_RAW_RETENTION: 'plan',
        INJURY_RAW_RETENTION_TARGET: 'production',
      },
    });

    expect(result.status).toBe('planned');
    expect(result.outcome).toBe('planned_archival');
    expect(result.mutations.database).toBe(0);
    expect(store.objects.size).toBe(0);
  });

  it('blocks execute archive when export is not authorized and archives are missing', async () => {
    const pool = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('cutoff_et')) return { rows: [{ cutoff_et: '2026-11-26' }] };
        if (sql.includes('SELECT DISTINCT b.season')) return { rows: [{ season: '2025' }] };
        if (sql.includes('FROM eligible')) {
          return {
            rows: [{ season: '2025', partition: '2026-11-01', row_count: '10', avg_payload: '500' }],
          };
        }
        if (sql.includes('count(DISTINCT provider_player_id)')) {
          return {
            rows: [
              {
                eligible_rows: '10',
                eligible_players: '2',
                oldest: '2026-11-01T00:00:00.000Z',
                newest: '2026-11-01T00:00:00.000Z',
              },
            ],
          };
        }
        if (sql.includes("::date - $1::int") && sql.includes('COUNT')) {
          return { rows: [{ count: '10' }] };
        }
        if (sql.includes('COUNT(*)')) return { rows: [{ count: '20' }] };
        // coverage gate queries
        if (sql.includes('count(*)::int AS n')) return { rows: [{ n: 0 }] };
        return { rows: [] };
      }),
    } as unknown as import('pg').Pool;

    const result = await runInjuryRawRetentionEntry({
      pool,
      archiveStore: memoryStore(),
      archiveReader: { objectExists: async () => false, getJson: async () => null },
      rawPrefix: 'raw',
      env: {
        INJURY_RAW_RETENTION: 'execute',
        INJURY_RAW_RETENTION_EXECUTE: 'authorized',
        INJURY_RAW_RETENTION_TARGET: 'production',
        INJURY_RAW_RETENTION_EGRESS_BUDGET_BYTES: '1000000',
        // ALLOW_EXPORT intentionally absent
      },
      tryLock: async () => true,
      unlock: async () => undefined,
    });

    expect(result.status).toBe('blocked');
    expect(result.outcome).toBe('export_not_authorized');
    expect(result.mutations.database).toBe(0);
  });

  it('fails closed when egress budget is missing on execute', async () => {
    const pool = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('cutoff_et')) return { rows: [{ cutoff_et: '2026-11-26' }] };
        if (sql.includes('SELECT DISTINCT b.season')) return { rows: [{ season: '2025' }] };
        if (sql.includes('FROM eligible')) {
          return {
            rows: [{ season: '2025', partition: '2026-11-01', row_count: '10', avg_payload: '500' }],
          };
        }
        if (sql.includes("::date - $1::int") && sql.includes('COUNT')) {
          return { rows: [{ count: '10' }] };
        }
        if (sql.includes('COUNT(*)')) return { rows: [{ count: '20' }] };
        return { rows: [] };
      }),
    } as unknown as import('pg').Pool;

    const result = await runInjuryRawRetentionEntry({
      pool,
      archiveStore: memoryStore(),
      archiveReader: { objectExists: async () => false, getJson: async () => null },
      rawPrefix: 'raw',
      env: {
        INJURY_RAW_RETENTION: 'execute',
        INJURY_RAW_RETENTION_EXECUTE: 'authorized',
        INJURY_RAW_RETENTION_TARGET: 'production',
      },
      tryLock: async () => true,
      unlock: async () => undefined,
    });

    expect(result.outcome).toBe('egress_budget_refusal');
  });
});
