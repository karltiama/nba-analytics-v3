import { describe, expect, it } from 'vitest';
import {
  PROPS_CONTROL_BATCH_LIMIT,
  PROPS_CONTROL_HOT_WINDOW_DAYS,
  classifyPropsControlPreserveReason,
  propsControlMode,
  runPropsControlRetention,
} from '@/lib/historical/props-control-retention';
import { runLifecycleInvocation } from '@/lib/lifecycle/orchestrator';

describe('props control retention', () => {
  it('stays disabled unless plan or authorized execute is set', () => {
    expect(propsControlMode({})).toBe('disabled');
    expect(propsControlMode({ PROPS_CONTROL_RETENTION: 'execute' })).toBe('disabled');
    expect(propsControlMode({ PROPS_CONTROL_RETENTION: 'plan', PROPS_CONTROL_RETENTION_EXECUTE: 'authorized' })).toBe('disabled');
    expect(propsControlMode({ PROPS_CONTROL_RETENTION: 'plan' })).toBe('plan');
    expect(propsControlMode({
      PROPS_CONTROL_RETENTION: 'execute',
      PROPS_CONTROL_RETENTION_EXECUTE: 'authorized',
    })).toBe('execute');
    expect(PROPS_CONTROL_HOT_WINDOW_DAYS).toBe(14);
    expect(PROPS_CONTROL_BATCH_LIMIT).toBe(25);
  });

  it('preserves unfinalized and active games even when aged and archived', async () => {
    expect(classifyPropsControlPreserveReason({
      gameId: '10',
      historicallyPreservedGameIds: new Set(),
    })).toBe('unfinalized');
    expect(classifyPropsControlPreserveReason({
      gameId: '10',
      historicallyPreservedGameIds: new Set(['10']),
      activeGameIds: new Set(['10']),
    })).toBe('active_game');

    const preserved = await runPropsControlRetention({
      env: { PROPS_CONTROL_RETENTION: 'execute', PROPS_CONTROL_RETENTION_EXECUTE: 'authorized' },
      historicallyPreservedGameIds: new Set(),
      query: async () => ({
        rows: [{
          pull_run_id: '1',
          game_id: '10',
          status: 'success',
          archive_status: 'archived',
          archive_key: 'k',
          completed_at: '2026-01-01T00:00:00.000Z',
        }],
      }),
      archiveMetadata: async () => undefined,
    });
    expect(preserved).toMatchObject({
      status: 'executed',
      eligible: 0,
      expired: 0,
      preserved: 1,
      preservedReasons: { unfinalized: 1 },
    });
  });

  it('expires research-finalized or restoration-owned control rows after archive callback', async () => {
    const deleted: string[] = [];
    const expired = await runPropsControlRetention({
      env: { PROPS_CONTROL_RETENTION: 'execute', PROPS_CONTROL_RETENTION_EXECUTE: 'authorized' },
      historicallyPreservedGameIds: new Set(['10']),
      archiveMetadata: async () => undefined,
      verifyPullArchives: async () => ({ ok: true }),
      query: async (sql) => {
        if (sql.includes('SELECT gr.pull_run_id')) {
          return {
            rows: [{
              pull_run_id: '1',
              game_id: '10',
              status: 'success',
              archive_status: 'archived',
              archive_key: 'k',
              completed_at: '2026-01-01T00:00:00.000Z',
            }],
          };
        }
        if (sql.includes('DELETE FROM raw.player_prop_game_runs')) {
          deleted.push('game_run');
          return { rows: [{ game_id: '10' }] };
        }
        return { rows: [] };
      },
    });
    expect(expired.status).toBe('executed');
    expect(expired.eligible).toBe(1);
    expect(expired.expired).toBe(1);
    expect(deleted).toEqual(['game_run']);
  });

  it('blocks execute without metadata archive and when pull verification fails', async () => {
    const missingArchive = await runPropsControlRetention({
      env: { PROPS_CONTROL_RETENTION: 'execute', PROPS_CONTROL_RETENTION_EXECUTE: 'authorized' },
      historicallyPreservedGameIds: new Set(['10']),
      query: async () => ({
        rows: [{
          pull_run_id: '1',
          game_id: '10',
          status: 'success',
          archive_status: 'archived',
          archive_key: 'k',
          completed_at: '2026-01-01T00:00:00.000Z',
        }],
      }),
    });
    expect(missingArchive).toMatchObject({ status: 'blocked', reason: 'metadata_archive_required', expired: 0 });

    const badPull = await runPropsControlRetention({
      env: { PROPS_CONTROL_RETENTION: 'execute', PROPS_CONTROL_RETENTION_EXECUTE: 'authorized' },
      historicallyPreservedGameIds: new Set(['10']),
      archiveMetadata: async () => undefined,
      verifyPullArchives: async () => ({ ok: false, reason: 'corrupt_archive' }),
      query: async () => ({
        rows: [{
          pull_run_id: '1',
          game_id: '10',
          status: 'success',
          archive_status: 'archived',
          archive_key: 'k',
          completed_at: '2026-01-01T00:00:00.000Z',
        }],
      }),
    });
    expect(badPull).toMatchObject({ status: 'blocked', reason: 'corrupt_archive', expired: 0 });
  });

  it('stops a lifecycle stage when archive fails and does not call expire', async () => {
    let expireCalled = false;
    const run = await runLifecycleInvocation({
      env: { LIFECYCLE_ORCHESTRATOR: 'enabled' },
      stages: [{
        name: 'props_control',
        archive: async () => ({ ok: false, reason: 'archive_missing' }),
        expire: async () => {
          expireCalled = true;
          return { status: 'executed', expired: 5 };
        },
      }],
    });
    expect(expireCalled).toBe(false);
    expect(run.results[0]).toMatchObject({ status: 'blocked', expired: 0, reason: 'archive_missing' });
  });
});
