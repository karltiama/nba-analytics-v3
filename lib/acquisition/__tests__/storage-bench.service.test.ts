import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createStorageItPgClient, loadStorageItEnv } from '@/lib/acquisition/storage-it';
import { defaultBenchEnvFile, runStorageBenchmark } from '@/lib/acquisition/storage-bench';

const enabled = process.env.COURT_CONTEXT_STORAGE_IT === '1' && process.env.COURT_CONTEXT_STORAGE_BENCH === '1';
const service = enabled ? describe : describe.skip;

service('storage benchmark smoke', () => {
  afterAll(() => {
    delete process.env.COURT_CONTEXT_STORAGE_BENCH;
  });

  it('deletes only eligible synthetic rows and leaves the integration database unchanged', async () => {
    const it = createStorageItPgClient(loadStorageItEnv(defaultBenchEnvFile()));
    await it.connect();
    const before = await it.query<{ count: string }>('SELECT count(*)::text AS count FROM raw.acquisition_requests');
    await it.end();
    const result = await runStorageBenchmark({
      mode: 'smoke',
      repoRoot: path.resolve(__dirname, '../../..'),
      originMs: Date.parse('2026-11-30T18:00:00.000Z'),
    });
    const vacuum = result.scenarios.find((scenario) => scenario.scenario === 'vacuum');
    const retain = result.scenarios.find((scenario) => scenario.scenario === 'retain');
    const ingest = result.scenarios.find((scenario) => scenario.scenario === 'ingest');
    expect(result.scenarios.every((scenario) => scenario.completed)).toBe(true);
    expect(ingest?.retention).toBeNull();
    expect(retain?.retention?.deleted).toBe(result.population.eligible + result.population.cycleEligible);
    expect(retain?.retention?.replayed).toBe(retain?.retention?.deleted);
    expect(vacuum?.retention?.stopped).toBe(false);
    const afterVacuum = vacuum?.snapshots.find((item) => item.label === 'after-initial-vacuum');
    const beforeVacuum = vacuum?.snapshots.find((item) => item.label === 'after-initial-delete');
    expect(beforeVacuum && afterVacuum && afterVacuum.heapBytes <= beforeVacuum.heapBytes * 2).toBe(true);
    const again = createStorageItPgClient(loadStorageItEnv(defaultBenchEnvFile()));
    await again.connect();
    const after = await again.query<{ count: string }>('SELECT count(*)::text AS count FROM raw.acquisition_requests');
    await again.end();
    expect(after.rows[0]?.count).toBe(before.rows[0]?.count);
  }, 180_000);
});
