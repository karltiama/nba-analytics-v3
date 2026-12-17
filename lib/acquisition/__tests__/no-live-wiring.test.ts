import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '../../..');
const SCAN_DIRS = ['lambda', 'lib', 'app', 'scripts', 'infra'];
const SKIP = new Set(['node_modules', '.next', 'dist', 'build', '.terraform', '__tests__']);
const ACQ_DIR = path.join(ROOT, 'lib', 'acquisition');
const IMPORT_PATTERN = /lib\/acquisition(?:['"/]|$)|from ['"](?:\.{1,2}\/)+(?:\.\.\/)*acquisition['"]/;

function walk(dir: string, out: string[]): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (SKIP.has(name)) continue;
    const full = path.join(dir, name);
    if (full.startsWith(ACQ_DIR)) continue;
    const st = statSync(full);
    if (st.isDirectory()) walk(full, out);
    else if (/\.(ts|tsx|mts|js|mjs|cjs)$/.test(name)) out.push(full);
  }
}

/**
 * game-status-sync and the display-only scoreboard collector. Props / odds / injuries stay unwired.
 * The storage-it prepare script is the opt-in local schema entry. It does not call the retention executor.
 * The storage benchmark script is the only extra entry, and it is opt-in.
 */
const ALLOWED_IMPORTERS = new Set([
  'lib/games/status-sync-acquisition.ts',
  'lib/games/status-sync-lambda.ts',
  'lib/scoreboard/lambda.ts',
  'scripts/storage-it-prepare.ts',
  'scripts/storage-bench.ts',
  // Local publication tools use the isolated client. They do not call the retention executor.
  'lib/historical/props-archive-operator.ts',
  'scripts/ops/historical-props-archive.ts',
  'scripts/ops/historical-props-offline-batch.ts',
  'scripts/ops/historical-props-publish.ts',
  // M.0B bounded starters recovery: operator CLI, archive-before-serve. Not a Lambda; no retention executor.
  'lib/postgame/starters-recovery.ts',
  'scripts/ingestion/backfill-game-starters-2026.ts',
  'scripts/ingestion/verify-starters-recovery.ts',
]);
const PRODUCTION_IMPORTERS = [
  'lib/games/status-sync-acquisition.ts',
  'lib/games/status-sync-lambda.ts',
  'lib/scoreboard/lambda.ts',
  'scripts/storage-it-prepare.ts',
];

describe('acquisition primitive wiring is limited to game-status-sync and the scoreboard collector', () => {
  it('no source outside lib/acquisition imports it except the allowlisted files', () => {
    const files: string[] = [];
    for (const d of SCAN_DIRS) walk(path.join(ROOT, d), files);
    expect(files.length).toBeGreaterThan(50);
    const importers = files
      .filter((f) => IMPORT_PATTERN.test(readFileSync(f, 'utf8')))
      .map((f) => path.relative(ROOT, f).replace(/\\/g, '/'));
    expect(importers.filter((f) => !ALLOWED_IMPORTERS.has(f))).toEqual([]);
    expect([...ALLOWED_IMPORTERS].every((f) => importers.includes(f))).toBe(true);
  });

  it('does not import the retention executor from production entry points', () => {
    for (const file of [...PRODUCTION_IMPORTERS, ...ALLOWED_IMPORTERS]) {
      if (file === 'scripts/storage-bench.ts') continue;
      expect(readFileSync(path.join(ROOT, file), 'utf8')).not.toContain('retention-executor');
    }
    for (const file of PRODUCTION_IMPORTERS) {
      expect(readFileSync(path.join(ROOT, file), 'utf8')).not.toContain('storage-bench');
    }
  });
});
