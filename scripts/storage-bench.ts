/**
 * Opt-in acquisition storage benchmark.
 * Usage: COURT_CONTEXT_STORAGE_IT=1 COURT_CONTEXT_STORAGE_BENCH=1 npx tsx scripts/storage-bench.ts smoke|representative
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { runStorageBenchmark, type BenchMode } from '../lib/acquisition/storage-bench';

async function main() {
  const mode = process.argv[2];
  if (mode !== 'smoke' && mode !== 'representative') {
    console.error('usage: tsx scripts/storage-bench.ts smoke|representative');
    process.exit(1);
  }
  if (process.env.COURT_CONTEXT_STORAGE_IT !== '1' || process.env.COURT_CONTEXT_STORAGE_BENCH !== '1') {
    console.error('benchmark execution is not enabled');
    process.exit(1);
  }
  const result = await runStorageBenchmark({
    mode: mode as BenchMode,
    repoRoot: path.resolve(__dirname, '..'),
  });
  const file = path.join(homedir(), 'Desktop', `courtcontext-m7a-benchmark-results-2026-11-30.json`);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(result, null, 2)}\n`);
  console.log(`wrote ${file}`);
  if (result.scenarios.some((scenario) => !scenario.completed)) process.exitCode = 2;
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : 'storage benchmark failed';
  console.error(message);
  process.exit(1);
});
