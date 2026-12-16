import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { GameCard, type Game } from '@/components/betting/GameCard';
import { readCardContextPayload, slateFreshnessLabel } from '@/lib/scoreboard/card-context/client';
import { scoreboardGame, scoreboardResponse } from '@/lib/scoreboard/fixtures';
import { mergeTodaysGames } from '@/lib/scoreboard/slate-merge';

const wireStory = {
  kind: 'out',
  headline: 'Curry is out',
  detail: 'Curry averages 29.4 points.',
  form: { away: { wins: 3, losses: 2 }, home: { wins: 4, losses: 1 } },
  line: {
    path: [
      { at: '2026-12-16T14:00:00.000Z', home_spread: -1.5 },
      { at: '2026-12-16T21:15:00.000Z', home_spread: -4.5 },
    ],
    open_total: 233.5,
  },
  ranks: { away: { offense: 13, defense: 14 }, home: { offense: 18, defense: 15 } },
  absences: {
    away: { players: [{ name: 'Curry', status: 'Out', ppg: 29.43, games: 14 }], extra: 2 },
    home: { players: [{ name: 'Edwards', status: 'Q', ppg: 33.3, games: 4 }], extra: 0 },
  },
  affected: {
    player: 'Curry',
    lines_at: '2026-12-16T19:02:00.000Z',
    before_news: true,
    rows: [
      { name: 'Bassey', minutes: [14.2, 21], points: [8.75, 10.5], games: [12, 11], line: 9.5 },
      { name: 'Cryer', minutes: [6.8, 13.6], points: [5.5, 6.6], games: [8, 8], line: null },
    ],
  },
};

function payload(story: unknown) {
  return readCardContextPayload({
    schema_version: 'card-context.v1',
    games: {
      '5001': {
        schedule: { text: 'Both teams on 1 day rest' },
        injuries: { status: 'listed', text: 'GSW: Curry (Out)', teams: null, as_of: '2026-12-16T22:00:00.000Z', as_of_label: 'as of 5:00 PM ET' },
        story,
      },
    },
  })?.['5001'];
}

function card(over: Partial<Game>, lifecycle: 'scheduled' | 'live' = 'scheduled'): string {
  const game = mergeTodaysGames(
    scoreboardResponse([
      scoreboardGame({ game_id: '5001', lifecycle, home: lifecycle === 'live' ? { score: 10 } : {}, visitor: lifecycle === 'live' ? { score: 8 } : {} }),
    ])
  )[0];
  if (!game) throw new Error('fixture card missing');
  const odds = {
    hasOdds: true,
    overUnder: 228.5,
    awayOdds: { moneyline: 149, spread: 4.5, spreadOdds: -110 },
    homeOdds: { moneyline: -178, spread: -4.5, spreadOdds: -110 },
  };
  return renderToStaticMarkup(
    createElement(GameCard, { game: { ...game, ...odds, ...over }, presentation: 'scoreboard', researchDate: '2026-12-16' })
  );
}

describe('story card', () => {
  it('leads with the headline and shows the numbers behind it', () => {
    const html = card({ pregameContext: payload(wireStory) });
    expect(html).toContain('data-story="out"');
    expect(html).toContain('Curry is out');
    expect(html).toContain('data-line-chart');
    expect(html).toContain('was 233.5');
    expect(html).toContain('Last 5: 3-2');
    expect(html).toContain('Edwards<span class="type-metadata"> 4 g</span>');
    expect(html).not.toContain('Market implied probability');
    expect(html).not.toContain('#20B95A');
  });

  it('shows affected props with sample sizes, missing lines, and lines older than the news', () => {
    const html = card({ pregameContext: payload(wireStory) });
    expect(html).toContain('Props affected without Curry');
    expect(html).toContain('14 → 21');
    expect(html).toContain('None yet');
    expect(html).toContain('Lines from 2:02 PM, before the news. 8–12 games with Curry, 8–11 without.');
    expect(html).not.toContain('data-story-ranks');
  });

  it('falls back to league ranks without a qualifying sample', () => {
    const html = card({ pregameContext: payload({ ...wireStory, affected: null }) });
    expect(html).toContain('data-story-ranks');
    expect(html).toContain('13th');
    expect(html).not.toContain('Props affected');
  });

  it('does not say nobody is out when the report is unavailable', () => {
    const html = card({ pregameContext: payload({ ...wireStory, absences: null }) });
    expect(html).toContain('No injury report yet.');
    expect(html).not.toContain('Nobody listed');
  });

  it('holds the space while loading, and keeps the plain card without a story', () => {
    expect(card({ storyPending: true })).toContain('data-story="loading"');
    expect(card({ storyPending: true })).toContain('aria-busy="true"');
    expect(card({ storyPending: true })).toContain('Loading game context');
    expect(card({ storyPending: true })).toContain('data-story-skeleton');
    expect(card({ pregameContext: payload(wireStory) })).not.toMatch(/aria-busy|animate-pulse/);
    const plain = card({ pregameContext: payload({ headline: 4 }) });
    expect(plain).not.toContain('data-story');
    expect(plain).toContain('data-card-context-body');
  });

  it('does not say lines are missing while prices are still loading', () => {
    const loading = card({ storyPending: true, oddsPending: true, hasOdds: false });
    expect(loading).toContain('data-market-skeleton');
    expect(loading).not.toContain('Lines are not posted yet.');
    expect(card({ pregameContext: payload(wireStory), hasOdds: false })).toContain('Lines are not posted yet.');
    expect(card({ storyPending: true })).not.toContain('data-market-skeleton');
  });

  it('leaves live cards alone', () => {
    expect(card({ pregameContext: payload(wireStory), storyPending: true }, 'live')).not.toContain('data-story');
  });
});

describe('slate freshness line', () => {
  const now = new Date('2026-12-16T22:30:00.000Z');
  it('uses the newest time of each, and dates an older one', () => {
    expect(
      slateFreshnessLabel({ linesAt: ['2026-12-16T20:15:00.000Z', '2026-12-16T21:15:00.000Z', null], injuriesAt: ['2026-12-15T22:00:00.000Z'], now })
    ).toBe('Lines: DraftKings, 4:15 PM · Injuries: Dec 15, 5:00 PM ET');
    expect(slateFreshnessLabel({ linesAt: [], injuriesAt: [undefined], now })).toBeNull();
  });
});
