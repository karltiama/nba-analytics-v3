import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { GameCard, type Game } from '@/components/betting/GameCard';
import type { CardInjuryTeam, CardRestTeams } from '@/lib/scoreboard/card-context/client';
import { scoreboardGame, scoreboardResponse } from '@/lib/scoreboard/fixtures';
import { mergeTodaysGames } from '@/lib/scoreboard/slate-merge';

function slate(lifecycle: 'scheduled' | 'live' | 'final', scores?: { home: number; visitor: number }) {
  const game = mergeTodaysGames(
    scoreboardResponse([
      scoreboardGame({
        game_id: '5001',
        lifecycle,
        period: lifecycle === 'scheduled' ? null : 2,
        clock: lifecycle === 'final' ? null : '5:00',
        home: scores ? { score: scores.home } : {},
        visitor: scores ? { score: scores.visitor } : {},
      }),
    ])
  )[0];
  if (!game) throw new Error('fixture card missing');
  return game;
}

function html(game: Game) {
  return renderToStaticMarkup(createElement(GameCard, { game, presentation: 'scoreboard', researchDate: '2026-10-09' }));
}

function teams(
  away: { abbr: string; players: CardInjuryTeam['players']; extra?: number },
  home: { abbr: string; players: CardInjuryTeam['players']; extra?: number }
): CardInjuryTeam[] {
  return [
    { abbr: away.abbr, players: away.players, extra: away.extra ?? 0 },
    { abbr: home.abbr, players: home.players, extra: home.extra ?? 0 },
  ];
}

const REST: CardRestTeams = {
  away: { kind: 'rest', daysRest: 2, backToBack: false, thirdInFour: false },
  home: { kind: 'rest', daysRest: 0, backToBack: true, thirdInFour: false },
};

function context(
  injuryTeams: CardInjuryTeam[],
  asOfLabel = 'as of 5:00 PM ET',
  injuryStatus: 'listed' | 'none' | 'unavailable' = 'listed'
) {
  return {
    schedule: 'CLE 2 days rest · OKC on 2nd night of a back-to-back',
    restTeams: REST as CardRestTeams | null,
    injuries: 'kept for older clients',
    injuryStatus,
    injuryTeams,
    asOfLabel,
  };
}

function column(markup: string, side: 'away' | 'home'): string {
  const match = markup.match(new RegExp(`<div\\b[^>]*data-card-injuries="${side}"[^>]*>([\\s\\S]*?)</div>`));
  if (!match) throw new Error(`missing ${side} injury column`);
  return match[1];
}

function chips(markup: string): Array<{ status: string; title: string }> {
  return [...markup.matchAll(/<span\b[^>]*data-injury-status="([^"]+)"[^>]*title="([^"]+)"/g)].map((match) => ({
    status: match[1],
    title: match[2],
  }));
}

function inner(markup: string, attr: string): string {
  const match = markup.match(new RegExp(`<p\\b[^>]*${attr}[^>]*>([\\s\\S]*?)</p>`));
  if (!match) throw new Error(`missing <p ${attr}>`);
  return match[1];
}

describe('GameCard pregame context', () => {
  const listed = teams(
    {
      abbr: 'CLE',
      players: [
        { name: 'Allen', status: 'Out' },
        { name: 'Mobley', status: 'Doubtful' },
      ],
      extra: 1,
    },
    {
      abbr: 'OKC',
      players: [{ name: 'Williams', status: 'Q' }],
    }
  );

  it('puts away injuries left, rest in the middle, and home injuries right', () => {
    const rendered = html({ ...slate('scheduled'), pregameContext: context(listed, 'as of Nov 1, 5:00 PM ET') });
    expect(rendered).toContain('data-card-context-columns');
    expect(rendered).toContain('grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]');
    const away = rendered.indexOf('data-card-injuries="away"');
    const rest = rendered.indexOf('data-card-schedule');
    const home = rendered.indexOf('data-card-injuries="home"');
    expect(away).toBeGreaterThan(-1);
    expect(rest).toBeGreaterThan(away);
    expect(home).toBeGreaterThan(rest);

    expect(chips(column(rendered, 'away'))).toEqual([
      { status: 'Out', title: 'Allen · Out' },
      { status: 'Doubtful', title: 'Mobley · Doubtful' },
    ]);
    expect(column(rendered, 'away')).toContain('+1 more');
    expect(chips(column(rendered, 'home'))).toEqual([{ status: 'Q', title: 'Williams · Q' }]);
    expect(column(rendered, 'home')).not.toContain('more');
    expect(inner(rendered, 'data-card-as-of')).toBe('as of Nov 1, 5:00 PM ET');
  });

  it('colors chips by status', () => {
    const rendered = html({ ...slate('scheduled'), pregameContext: context(listed) });
    expect(rendered).toMatch(/class="[^"]*text-\[#B42318\][^"]*"[^>]*data-injury-status="Out"/);
    expect(rendered).toMatch(/class="[^"]*text-\[#B54708\][^"]*"[^>]*data-injury-status="Doubtful"/);
    expect(rendered).toMatch(/class="[^"]*text-\[#8A5A00\][^"]*"[^>]*data-injury-status="Q"/);
  });

  it('shows rest days facing each other and flags a back-to-back or 3rd in 4', () => {
    const rendered = html({ ...slate('scheduled'), pregameContext: context(listed) });
    expect(rendered).toMatch(/data-rest-side="away"><span[^>]*>2<\/span>/);
    expect(rendered).toMatch(/data-rest-side="home"><span[^>]*>0<\/span><span[^>]*data-rest-flag="b2b"/);
    expect(rendered).toContain('CLE 2 days rest · OKC on 2nd night of a back-to-back');

    const third = html({
      ...slate('scheduled'),
      pregameContext: {
        ...context(listed),
        restTeams: {
          away: { kind: 'rest', daysRest: 1, backToBack: false, thirdInFour: true },
          home: { kind: 'opener' },
        },
      },
    });
    expect(third).toContain('data-rest-flag="3in4"');
    expect(third).not.toContain('data-rest-flag="b2b"');
    expect(third).toContain('Opener');
  });

  it('falls back to the schedule sentence when the payload has no per-team rest', () => {
    const rendered = html({ ...slate('scheduled'), pregameContext: { ...context(listed), restTeams: null } });
    expect(rendered).toContain('data-rest-text');
    expect(rendered).not.toContain('data-rest-side');
  });

  it('says full strength for a team with nobody listed', () => {
    const rendered = html({
      ...slate('scheduled'),
      pregameContext: context(teams({ abbr: 'CLE', players: [] }, { abbr: 'OKC', players: [{ name: 'Williams', status: 'Q' }] })),
    });
    expect(column(rendered, 'away')).toContain('Full strength');
    expect(column(rendered, 'home')).not.toContain('Full strength');

    const none = html({
      ...slate('scheduled'),
      pregameContext: { ...context([], 'as of 5:00 PM ET', 'none'), injuryTeams: null },
    });
    expect(column(none, 'away')).toContain('Full strength');
    expect(column(none, 'home')).toContain('Full strength');
    expect(inner(none, 'data-card-as-of')).toBe('as of 5:00 PM ET');
  });

  it('does not claim full strength when the injury report is unavailable', () => {
    const rendered = html({
      ...slate('scheduled'),
      pregameContext: {
        schedule: 'Both teams on 1 day rest',
        injuries: 'Injury report unavailable',
        injuryStatus: 'unavailable',
        injuryTeams: null,
        asOfLabel: 'as of 5:00 PM ET',
      },
    });
    expect(rendered).not.toContain('Full strength');
    expect(column(rendered, 'away')).toContain('No report yet');
    expect(column(rendered, 'home')).toContain('No report yet');
    expect(inner(rendered, 'data-card-as-of')).toBe('');
    expect(rendered).toContain('Both teams on 1 day rest');
  });

  it('keeps the fallback when context is missing and leaves live and final cards unchanged', () => {
    expect(html(slate('scheduled'))).toContain('No verified matchup context for this game yet.');
    expect(html(slate('scheduled'))).toContain('min-h-[96px]');
    expect(html(slate('scheduled'))).not.toContain('data-card-schedule');

    const withContext = context(teams({ abbr: 'CLE', players: [] }, { abbr: 'OKC', players: [] }), 'as of 5:00 PM ET', 'none');
    withContext.schedule = 'Both teams on 1 day rest';
    const live = html({
      ...slate('live', { home: 40, visitor: 38 }),
      pregameContext: withContext,
      matchupContext: 'Should not replace the live pulse.',
    });
    expect(live).toContain('data-context-panel="live"');
    expect(live).not.toContain('data-card-schedule');
    expect(live).not.toContain('data-card-context-body');
    expect(live).not.toContain('Both teams on 1 day rest');

    const finalGame = html({
      ...slate('final', { home: 110, visitor: 102 }),
      pregameContext: withContext,
    });
    expect(finalGame).toContain('data-context-panel="final"');
    expect(finalGame).not.toContain('data-card-schedule');
    expect(finalGame).not.toContain('data-card-context-body');
  });

  it('still renders a fixture matchupContext when no pregame lines are passed', () => {
    const game = slate('scheduled');
    const rendered = html({ ...game, matchupContext: 'Boston is rested; New York played last night.' });
    expect(rendered).toContain('Boston is rested; New York played last night.');
    expect(rendered).not.toContain('No verified matchup context for this game yet.');
    expect(rendered).not.toContain('data-card-context-body');
  });
});
