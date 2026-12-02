import { describe, expect, it } from 'vitest';
import {
  CONFIRMED_FINALS_FOR_DATE_SQL,
  confirmedFinalFromRow,
  loadConfirmedFinalsForDate,
  overlayConfirmedFinals,
  type ConfirmedFinalServing,
} from '../analytics-final-serving';
import { scoreboardGame } from '../fixtures';
import { presentScoreboardGame } from '../present';
import { serveScoreboard } from '../serve';
import { scoreboardToSlateGame } from '../slate-merge';
import { createMemoryScoreboardStore } from '../store';
import type { StoredScoreboardGame } from '../contract';

const OBSERVED = '2026-11-27T23:00:00.000Z';

function range(start: number, count: number): string[] {
  return Array.from({ length: count }, (_, index) => String(start + index));
}

const STALE_IDS = [
  ...range(21718193, 5),
  ...range(21718198, 6),
  ...range(21718204, 5),
];
const MISSING_IDS = [...range(21718209, 10), ...range(21718219, 7)];

function finalFor(gameId: string, etDate: string, home = 100, away = 90): ConfirmedFinalServing {
  return {
    gameId,
    season: 2026,
    etDate,
    seasonPhase: gameId === '21718193' ? 'IST' : 'REGULAR',
    scheduledTip: `${etDate}T00:00:00.000Z`,
    homeTeamId: '5',
    awayTeamId: '15',
    homeAbbr: 'CHI',
    awayAbbr: 'MEM',
    homeName: 'Chicago Bulls',
    awayName: 'Memphis Grizzlies',
    homeScore: home,
    awayScore: away,
  };
}

function staleGame(gameId: string, etDate: string, lifecycle: 'live' | 'scheduled') {
  return scoreboardGame({
    game_id: gameId,
    et_date: etDate,
    season_type: 'regular',
    lifecycle,
    provider_status: lifecycle === 'live' ? '3rd Qtr' : '2026-11-28T00:00:00.000Z',
    acquired_at: OBSERVED,
    last_changed_at: OBSERVED,
    stale: true,
    stale_reason: 'no_recent_observation',
    polling_state: lifecycle === 'live' ? 'active' : 'pending',
    home: { score: lifecycle === 'live' ? 49 : 0 },
    visitor: { score: lifecycle === 'live' ? 61 : 0 },
    box_score: {
      completeness: lifecycle === 'live' ? 'live_partial' : 'none',
      acquired_at: lifecycle === 'live' ? OBSERVED : null,
      players: lifecycle === 'live' ? [{ playerId: '1', teamId: '5', name: 'P', min: '12', pts: 4, reb: 1, ast: 1, fgm: 2, fga: 4, fg3m: 0, fg3a: 1, ftm: 0, fta: 0, oreb: 0, dreb: 1 }] : [],
    },
    market: {
      kind: 'current_pregame',
      vendor: 'example',
      vendor_label: 'Example',
      freshness: 'fresh',
      provider_updated_at: null,
      observed_at: OBSERVED,
      moneyline: { home: -110, away: -110 },
      spread: null,
      total: null,
    },
  });
}

describe('confirmed analytics finals on the scoreboard response', () => {
  it('corrects the 16 stale display rows and adds the 17 missing games without a new observation', () => {
    const stale = [
      ...STALE_IDS.slice(0, 5).map((id) => staleGame(id, '2026-11-27', 'live')),
      ...STALE_IDS.slice(5, 11).map((id) => staleGame(id, '2026-11-27', 'scheduled')),
      ...STALE_IDS.slice(11).map((id) => staleGame(id, '2026-11-28', 'scheduled')),
    ];
    const finals = [
      ...stale.map((game) => finalFor(game.game_id, game.et_date, 110, 101)),
      ...MISSING_IDS.slice(0, 10).map((id) => finalFor(id, '2026-11-29', 108, 99)),
      ...MISSING_IDS.slice(10).map((id) => finalFor(id, '2026-11-30', 102, 97)),
    ];
    const active = scoreboardGame({
      game_id: '21718226',
      et_date: '2026-12-02',
      lifecycle: 'live',
      acquired_at: OBSERVED,
      home: { score: 20 },
      visitor: { score: 18 },
    });
    const upcoming = scoreboardGame({
      game_id: '21718227',
      et_date: '2026-12-02',
      lifecycle: 'scheduled',
      acquired_at: OBSERVED,
    });
    const games = overlayConfirmedFinals([active, ...stale, upcoming], finals);

    expect(STALE_IDS).toHaveLength(16);
    expect(MISSING_IDS).toHaveLength(17);
    expect(games).toHaveLength(35);
    for (const id of STALE_IDS) {
      const game = games.find((row) => row.game_id === id)!;
      expect(game.lifecycle).toBe('final');
      expect(game.home.score).toBe(110);
      expect(game.visitor.score).toBe(101);
      expect(game.acquired_at).toBe(OBSERVED);
      expect(game.provider_status).toBe(id <= '21718197' ? '3rd Qtr' : '2026-11-28T00:00:00.000Z');
      expect(game.result_source).toBe('analytics_final');
      expect(game.market).toBeUndefined();
      expect(game.box_score.completeness).toBe(id <= '21718197' ? 'live_partial' : 'none');
    }
    for (const id of MISSING_IDS) {
      const game = games.find((row) => row.game_id === id)!;
      expect(game.lifecycle).toBe('final');
      expect(game.acquired_at).toBeNull();
      expect(game.last_changed_at).toBeNull();
      expect(game.provider_status).toBeNull();
      expect(game.result_source).toBe('analytics_final');
      expect(game.market).toBeUndefined();
      expect(game.box_score).toEqual({ completeness: 'none', acquired_at: null, players: [] });
      expect(game.season_type).toBe('regular');
    }
    expect(games.find((row) => row.game_id === '21718193')?.season_type).toBe('regular');
    const untouchedLive = games.find((row) => row.game_id === '21718226')!;
    const untouchedUpcoming = games.find((row) => row.game_id === '21718227')!;
    expect(untouchedLive.lifecycle).toBe('live');
    expect(untouchedLive.home.score).toBe(20);
    expect(untouchedLive.result_source).toBeUndefined();
    expect(untouchedUpcoming.lifecycle).toBe('scheduled');
    expect(untouchedUpcoming.result_source).toBeUndefined();
    expect(new Set(games.map((game) => game.game_id)).size).toBe(games.length);

    const partial = games.find((row) => row.game_id === '21718193')!;
    const presented = presentScoreboardGame(partial, '2026-12-02T23:40:00.000Z');
    expect(presented?.isFinal).toBe(true);
    expect(presented?.homeScore).toBe('110');
    expect(presented?.box.completeness).toBe('live_partial');
    expect(presented?.box.label).toBe('Partial box score');
    expect(presented?.leaders).toEqual({ kind: 'status', text: 'Box score being verified' });
    const partialCard = scoreboardToSlateGame(partial, '2026-12-02T23:40:00.000Z');
    expect(partialCard?.homeOdds).toEqual({ moneyline: null, spread: null, spreadOdds: null });
    expect(partialCard?.awayOdds).toEqual({ moneyline: null, spread: null, spreadOdds: null });
    expect(partialCard?.hasOdds).toBe(false);

    const missing = games.find((row) => row.game_id === '21718209')!;
    const missingCard = presentScoreboardGame(missing, '2026-12-02T23:40:00.000Z');
    expect(missingCard?.freshnessLabel).toBe('Updated time unavailable');
    expect(missingCard?.box.label).toBe('Box score not available');
    expect(scoreboardToSlateGame(missing, '2026-12-02T23:40:00.000Z')?.hasOdds).toBe(false);
  });

  it('leaves a matching stored final and a conflicting identity on the observation', () => {
    const correct = scoreboardGame({
      game_id: '21718193',
      et_date: '2026-11-27',
      lifecycle: 'final',
      acquired_at: OBSERVED,
      home: { score: 110 },
      visitor: { score: 101 },
    });
    const conflict = scoreboardGame({
      game_id: '21718194',
      et_date: '2026-11-27',
      lifecycle: 'live',
      acquired_at: OBSERVED,
      home: { provider_team_id: '9', score: 10 },
      visitor: { score: 12 },
    });
    const games = overlayConfirmedFinals(
      [correct, conflict],
      [finalFor('21718193', '2026-11-27', 110, 101), finalFor('21718194', '2026-11-27', 110, 101)]
    );
    expect(games[0]).toBe(correct);
    expect(games[1]).toBe(conflict);
    expect(games).toHaveLength(2);
  });

  it('loads the date in one query and drops a row that is not a complete final', async () => {
    const calls: unknown[][] = [];
    const finals = await loadConfirmedFinalsForDate(
      {
        query: async (sql, values) => {
          calls.push([sql, values]);
          return {
            rows: [
              {
                game_id: '21718209',
                season: 2026,
                et_date: '2026-11-29',
                season_phase: 'REGULAR',
                start_time: new Date('2026-11-29T00:00:00.000Z'),
                home_team_id: '5',
                away_team_id: '15',
                home_abbr: 'CHI',
                away_abbr: 'MEM',
                home_name: 'Chicago Bulls',
                away_name: 'Memphis Grizzlies',
                home_score: 108,
                away_score: 99,
              },
              { game_id: '21718210', home_score: null },
            ],
          };
        },
      },
      '2026-11-29'
    );
    expect(calls).toEqual([[CONFIRMED_FINALS_FOR_DATE_SQL, ['2026-11-29']]]);
    expect(CONFIRMED_FINALS_FOR_DATE_SQL).not.toMatch(/game_id\s*=\s*\$/);
    expect(CONFIRMED_FINALS_FOR_DATE_SQL).toMatch(/analytics\.teams/);
    expect(CONFIRMED_FINALS_FOR_DATE_SQL).not.toMatch(/raw\.teams/);
    expect(finals).toHaveLength(1);
    expect(confirmedFinalFromRow({ game_id: '1' })).toBeNull();
  });

  it('serves the analytics final when the loader is present and keeps the display slate when it fails', async () => {
    const store = createMemoryScoreboardStore();
    const observed: StoredScoreboardGame = {
      gameId: '21718193',
      season: 2026,
      seasonType: 'regular',
      seasonTypeSource: 'request_season_type',
      etDate: '2026-11-27',
      scheduledTip: '2026-11-27T00:00:00.000Z',
      lifecycle: 'live',
      providerStatus: '3rd Qtr',
      providerStatusState: null,
      period: 3,
      clock: '5:00',
      overtimePeriods: 0,
      homeTeamId: '5',
      visitorTeamId: '15',
      homeAbbr: 'CHI',
      visitorAbbr: 'MEM',
      homeName: 'Chicago Bulls',
      visitorName: 'Memphis Grizzlies',
      homeScore: 49,
      visitorScore: 61,
      gamesRequestId: 'req-existing',
      firstObservedAt: OBSERVED,
      lastObservedAt: OBSERVED,
      lastChangedAt: OBSERVED,
      terminalConfirmations: 0,
      finalObservedAt: null,
      pollingState: 'active',
      boxCompleteness: 'live_partial',
      boxRequestId: null,
      boxObservedAt: OBSERVED,
      finalBoxAttempts: 0,
    };
    await store.upsertGames([observed]);
    const env = { SCOREBOARD_SERVING_ENABLED: '1' };
    const params = new URLSearchParams('date=2026-11-27');
    const now = new Date('2026-12-02T23:00:00.000Z');
    const served = await serveScoreboard({
      env,
      params,
      now,
      store: () => store,
      loadConfirmedFinals: async () => [finalFor('21718193', '2026-11-27', 105, 108), finalFor('21718209', '2026-11-27', 108, 99)],
    });
    const games = (served.body as { games: Array<Record<string, unknown>> }).games;
    expect(games.map((game) => game.game_id)).toEqual(['21718193', '21718209']);
    expect(games[0]).toMatchObject({
      lifecycle: 'final',
      acquired_at: OBSERVED,
      provider_status: '3rd Qtr',
      result_source: 'analytics_final',
      home: { score: 105 },
      visitor: { score: 108 },
    });
    expect(games[1].acquired_at).toBeNull();
    expect(games[1].result_source).toBe('analytics_final');
    expect(games[1].market).toBeUndefined();

    const failed = await serveScoreboard({
      env,
      params,
      now,
      store: () => store,
      loadConfirmedFinals: async () => {
        throw new Error('analytics unavailable');
      },
    });
    const fallback = (failed.body as { games: Array<Record<string, unknown>> }).games;
    expect(fallback).toHaveLength(1);
    expect(fallback[0].lifecycle).toBe('live');
    expect(fallback[0].home.score).toBe(49);
    expect(fallback[0].result_source).toBeUndefined();
  });
});
