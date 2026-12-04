import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '../../..');
const strip = readFileSync(join(ROOT, 'components/betting/TrendingPlayerStrip.tsx'), 'utf8');

describe('UI.1B TrendingPlayerStrip copy', () => {
  it('labels the next opponent as Next vs', () => {
    expect(strip).toContain('Next vs {player.next_opponent_abbr}');
    expect(strip).not.toMatch(/>vs \{player\.next_opponent_abbr\}</);
  });

  it('removes the per-card L5 trend badge and keeps the section L5 vs SZN badge', () => {
    expect(strip).not.toContain("label: 'L5 trend'");
    expect(strip).not.toContain('L5 trend');
    expect(strip).toContain('L5 vs SZN');
  });
});
