import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '../../..');
const page = readFileSync(join(ROOT, 'app/dashboard/page.tsx'), 'utf8');

describe('UI.1B dashboard layout (direction A)', () => {
  it('has no sidebar wrapper or aside', () => {
    expect(page).not.toMatch(/<aside\b/);
    expect(page).not.toContain('xl:w-80');
    expect(page).not.toContain('xl:flex-row');
  });

  it('has no Pro slate briefing on the dashboard', () => {
    expect(page).not.toContain('AIInsightPanel');
    expect(page).not.toContain('ai-slate-insights');
    expect(page).not.toContain('slateSummary');
    expect(page).not.toContain('slateBriefingEligible');
  });

  it('keeps useBettingInsights for UnauthorizedPanel and drops Context Signals UI', () => {
    expect(page).toContain('useBettingInsights');
    expect(page).toContain('UnauthorizedPanel');
    expect(page).not.toMatch(/\bBettingInsights\b/);
    expect(page).not.toContain('BettingInsightsSkeleton');
  });

  it('orders games before Recent Form before BetFeed', () => {
    const gamesSection = page.indexOf('<section>');
    const strip = page.indexOf('<TrendingPlayerStrip');
    const feed = page.indexOf('<BetFeed');
    expect(gamesSection).toBeGreaterThan(-1);
    expect(strip).toBeGreaterThan(gamesSection);
    expect(feed).toBeGreaterThan(strip);
  });

  it('uses one container-sized grid rule for skeleton and games', () => {
    const rule =
      'grid-cols-[repeat(auto-fill,minmax(max(min(340px,100%),calc((100%-3rem)/4)),1fr))]';
    expect(page).toContain(rule);
    expect(page).toContain('GAMES_GRID_CLASS');
    expect(page.match(/className=\{GAMES_GRID_CLASS\}/g)).toHaveLength(2);
    expect(page).not.toContain('grid-cols-1 md:grid-cols-2 lg:grid-cols-3');
  });
});
