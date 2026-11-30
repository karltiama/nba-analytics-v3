import { describe, expect, it } from 'vitest';
import { buildFixturePlan, benchPopulation } from '@/lib/acquisition/storage-bench';

describe('storage benchmark plan', () => {
  it('keeps hot rows inside 14 days and expired rows outside it', () => {
    const origin = Date.parse('2026-11-30T18:00:00.000Z');
    const cutoff = origin - 14 * 24 * 60 * 60 * 1000;
    const population = benchPopulation('representative');
    const rows = buildFixturePlan({ mode: 'representative', scenario: 'vacuum', phase: 'initial', originMs: origin });
    expect(rows).toHaveLength(population.eligible + population.pinned + population.hot + population.unresolved + population.parents * 2);
    expect(rows.filter((row) => row.role === 'eligible').every((row) => Date.parse(row.started) < cutoff)).toBe(true);
    expect(rows.filter((row) => row.role === 'hot').every((row) => Date.parse(row.started) >= cutoff)).toBe(true);
    expect(rows.filter((row) => row.role === 'pinned').every((row) => Date.parse(row.started) < cutoff)).toBe(true);
    expect(new Set(rows.map((row) => row.id)).size).toBe(rows.length);
    const cycle = buildFixturePlan({ mode: 'representative', scenario: 'vacuum', phase: 4, originMs: origin });
    const oldestPin = Math.min(...rows.filter((row) => row.role === 'pinned').map((row) => Date.parse(row.started)));
    expect(cycle.filter((row) => row.role === 'eligible').every((row) => Date.parse(row.started) < oldestPin)).toBe(true);
    expect(cycle.filter((row) => row.role === 'hot').every((row) => Date.parse(row.started) >= cutoff)).toBe(true);
    expect(new Set(rows.map((row) => row.scopeId)).size).toBeGreaterThan(20);
    expect(new Set(rows.map((row) => row.family)).size).toBe(5);
  });

  it('refuses to run without the benchmark flag', async () => {
    const { runStorageBenchmark } = await import('@/lib/acquisition/storage-bench');
    const previousBench = process.env.COURT_CONTEXT_STORAGE_BENCH;
    const previousIt = process.env.COURT_CONTEXT_STORAGE_IT;
    delete process.env.COURT_CONTEXT_STORAGE_BENCH;
    delete process.env.COURT_CONTEXT_STORAGE_IT;
    await expect(runStorageBenchmark({ mode: 'smoke', repoRoot: process.cwd() })).rejects.toThrow(/not enabled/);
    if (previousBench == null) delete process.env.COURT_CONTEXT_STORAGE_BENCH;
    else process.env.COURT_CONTEXT_STORAGE_BENCH = previousBench;
    if (previousIt == null) delete process.env.COURT_CONTEXT_STORAGE_IT;
    else process.env.COURT_CONTEXT_STORAGE_IT = previousIt;
  });
});
