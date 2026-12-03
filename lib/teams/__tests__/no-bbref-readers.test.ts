import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '../../..');
const RELATIONS = [
  'bbref_' + 'player_game_stats',
  'bbref_' + 'team_game_stats',
  'bbref_' + 'team_season_stats',
  'bbref_' + 'schedule',
  'bbref_' + 'games',
];

function sourceFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === '__tests__') continue;
    const path = join(dir, entry);
    const info = statSync(path);
    if (info.isDirectory()) {
      found.push(...sourceFiles(path));
      continue;
    }
    if (!path.endsWith('.ts') && !path.endsWith('.tsx')) continue;
    if (path.endsWith('.test.ts') || path.endsWith('.test.tsx')) continue;
    found.push(path);
  }
  return found;
}

describe('application readers do not query Basketball Reference relations', () => {
  it('keeps app and lib free of those relations', () => {
    const hits: string[] = [];
    for (const path of [...sourceFiles(join(ROOT, 'app')), ...sourceFiles(join(ROOT, 'lib'))]) {
      const text = readFileSync(path, 'utf8');
      for (const relation of RELATIONS) {
        if (text.includes(relation)) hits.push(`${path} ${relation}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it('ranks defense from analytics team lines', () => {
    const text = readFileSync(join(ROOT, 'lib/teams/defensive-rankings.ts'), 'utf8');
    expect(text).toContain('analytics.team_game_stats');
    expect(text).toContain("g.status = 'Final'");
    expect(text).not.toContain('bbref_' + 'games');
  });
});
