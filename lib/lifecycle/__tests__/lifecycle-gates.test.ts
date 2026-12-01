import { describe, expect, it } from 'vitest';
import { persistedParentRequestId } from '@/lib/games/status-sync-acquisition';
import { outcomeReaderMode } from '@/lib/historical/props-outcome-loader';
import { propsControlMode, runPropsControlRetention } from '@/lib/historical/props-control-retention';
import { runLifecycleInvocation } from '@/lib/lifecycle/orchestrator';
import { admitInjuryIngestion, injuryMeasurementPermitted } from '@/lib/injuries/admission';
import { rawRetentionMode } from '@/lib/lifecycle/raw-retention-entry';
import { INJURY_PHYSICAL_GROWTH_BOUND_BYTES } from '@/lib/ops/storage-growth-bounds';
import { acquisitionRetentionMode } from '@/lib/acquisition/retention-entry';
import { finalizerTarget } from '../../../lambda/player-props-snapshot/src/historical-finalizer';

describe('lifecycle entry gates', () => {
  it('keeps a parent id only after the parent row exists', () => {
    expect(persistedParentRequestId({
      pendingRecorded: false,
      replacementInserted: false,
      requestId: 'new',
      previous: 'old',
    })).toBe('old');
    expect(persistedParentRequestId({
      pendingRecorded: true,
      replacementInserted: false,
      requestId: 'new',
      previous: null,
    })).toBe('new');
  });

  it('refuses a Supabase outcome host without approved egress', () => {
    expect(outcomeReaderMode({ HISTORICAL_OUTCOME_SOURCE: 'relational', HISTORICAL_OUTCOME_READER: 'enabled', SUPABASE_DB_URL: 'postgres://db.example.supabase.co/postgres' } as unknown as NodeJS.ProcessEnv)).toBe('off');
    expect(outcomeReaderMode({ HISTORICAL_OUTCOME_SOURCE: 'loopback', HISTORICAL_OUTCOME_READER: 'enabled', SUPABASE_DB_URL: 'postgres://127.0.0.1:55432/court_context_storage_it' } as unknown as NodeJS.ProcessEnv)).toBe('loopback');
  });

  it('does not expire a control row before finalization', async () => {
    expect(propsControlMode({})).toBe('disabled');
    const result = await runPropsControlRetention({
      env: { PROPS_CONTROL_RETENTION: 'execute', PROPS_CONTROL_RETENTION_EXECUTE: 'authorized' } as unknown as NodeJS.ProcessEnv,
      finalizedGameIds: new Set(),
      query: async () => ({ rows: [{ pull_run_id: '1', game_id: '10', status: 'success', archive_status: 'archived', archive_key: 'k', completed_at: '2026-01-01' }] }),
    });
    expect(result.expired).toBe(0);
    expect(result.preserved).toBe(1);
    const expired = await runPropsControlRetention({
      env: { PROPS_CONTROL_RETENTION: 'execute', PROPS_CONTROL_RETENTION_EXECUTE: 'authorized' } as unknown as NodeJS.ProcessEnv,
      finalizedGameIds: new Set(['10']),
      archiveMetadata: async () => undefined,
      query: async (sql: string) => sql.includes('DELETE FROM raw.player_prop_game_runs')
        ? { rows: [{ pull_run_id: '1', game_id: '10' }] }
        : sql.includes('SELECT gr.pull_run_id')
          ? { rows: [{ pull_run_id: '1', game_id: '10', status: 'success', archive_status: 'archived', archive_key: 'k', completed_at: '2026-01-01' }] }
          : { rows: [] },
    });
    expect(expired.expired).toBe(1);
  });

  it('stops expiration when the archive stage fails', async () => {
    const run = await runLifecycleInvocation({
      env: { LIFECYCLE_ORCHESTRATOR: 'enabled' } as unknown as NodeJS.ProcessEnv,
      stages: [{
        name: 'odds',
        archive: async () => ({ ok: false, reason: 'archive_missing' }),
        expire: async () => ({ status: 'executed', expired: 5 }),
      }],
    });
    expect(run.results[0]).toMatchObject({ status: 'blocked', expired: 0, reason: 'archive_missing' });
  });

  it('uses the reviewed injury bound and stays inactive without a reservation store', async () => {
    const inactive = await admitInjuryIngestion({
      invocationId: '1',
      now: '2026-12-01T00:00:00.000Z',
      measurement: { clusterBytes: 1, measuredAt: '2026-12-01T00:00:00.000Z', source: 'test', valid: true, complete: true },
    });
    expect(inactive.allowed).toBe(false);
    expect(inactive.boundBytes).toBe(INJURY_PHYSICAL_GROWTH_BOUND_BYTES);
    expect(acquisitionRetentionMode({})).toBe('disabled');
    expect(finalizerTarget({})).toBe('disabled');
    expect(finalizerTarget({ HISTORICAL_FINALIZER: 'enabled', HISTORICAL_FINALIZER_TARGET: 'production' } as unknown as NodeJS.ProcessEnv)).toBe('disabled');
    expect(finalizerTarget({ HISTORICAL_FINALIZER: 'enabled', HISTORICAL_FINALIZER_TARGET: 'production', HISTORICAL_FINALIZER_EXECUTE: 'authorized' } as unknown as NodeJS.ProcessEnv)).toBe('production');
    expect(rawRetentionMode({}, 'ODDS')).toBe('disabled');
    expect(rawRetentionMode({ INJURY_RETENTION: 'execute' } as unknown as NodeJS.ProcessEnv, 'INJURY')).toBe('disabled');
    expect(rawRetentionMode({ ODDS_RETENTION: 'plan' } as unknown as NodeJS.ProcessEnv, 'ODDS')).toBe('plan');
    expect(injuryMeasurementPermitted({ SUPABASE_DB_URL: 'postgres://db.example.supabase.co/postgres' } as unknown as NodeJS.ProcessEnv)).toBe(false);
  });
});
