import { describe, expect, it } from 'vitest';
import type { StoredScoreboardGame } from '../contract';
import {
  DISPLAY_RECONCILIATION_AUTHORIZATION_ENV,
  classifyDisplayGame,
  displayReconciliationAuthorization,
  liveScoreboardWindow,
  outsideLiveScoreboardWindow,
  reconcileDisplayGames,
  type AnalyticsFinalRecord,
} from '../display-reconciliation';
import { createMemoryScoreboardStore } from '../store';

const OBSERVED = '2026-11-27T20:00:00.000Z';

function analytics(overrides: Partial<AnalyticsFinalRecord> = {}): AnalyticsFinalRecord {
  return {
    gameId: '21718193',
    status: 'Final',
    etDate: '2026-11-27',
    seasonPhase: 'IST',
    homeTeamId: '20',
    awayTeamId: '16',
    homeScore: 105,
    awayScore: 108,
    ...overrides,
  };
}

function display(overrides: Partial<StoredScoreboardGame> = {}): StoredScoreboardGame {
  return {
    gameId: '21718193',
    season: 2026,
    seasonType: 'regular',
    seasonTypeSource: 'request_season_type',
    etDate: '2026-11-27',
    scheduledTip: '2026-11-27T23:00:00.000Z',
    homeTeamId: '20',
    homeAbbr: 'NYK',
    homeName: 'Knicks',
    homeScore: 49,
    visitorTeamId: '16',
    visitorAbbr: 'MIA',
    visitorName: 'Heat',
    visitorScore: 61,
    providerStatus: '3rd Qtr',
    providerStatusState: null,
    period: 3,
    clock: '5:00',
    overtimePeriods: 0,
    lifecycle: 'live',
    gamesRequestId: 'req-observed',
    firstObservedAt: OBSERVED,
    lastObservedAt: OBSERVED,
    lastChangedAt: OBSERVED,
    terminalConfirmations: 0,
    finalObservedAt: null,
    pollingState: 'active',
    boxCompleteness: 'live_partial',
    boxRequestId: 'box-observed',
    boxObservedAt: OBSERVED,
    finalBoxAttempts: 1,
    ...overrides,
  };
}

function storeWith(row: StoredScoreboardGame | null) {
  const store = createMemoryScoreboardStore();
  if (row) store.games.set(row.gameId, row);
  store.lines.set('21718193', [
    {
      gameId: '21718193',
      playerId: '1',
      teamId: '20',
      name: 'Partial',
      min: '12',
      pts: 8,
      reb: 2,
      ast: 1,
      fgm: 3,
      fga: 6,
      fg3m: 1,
      fg3a: 2,
      ftm: 1,
      fta: 2,
      oreb: 0,
      dreb: 2,
    },
  ]);
  return store;
}

describe('scoreboard display reconciliation', () => {
  it('keeps the live collector on yesterday through tomorrow', () => {
    expect(liveScoreboardWindow('2026-12-02')).toEqual({ startDate: '2026-12-01', endDate: '2026-12-03' });
    expect(outsideLiveScoreboardWindow('2026-11-30', '2026-12-02')).toBe(true);
    expect(outsideLiveScoreboardWindow('2026-12-01', '2026-12-02')).toBe(false);
  });

  it('plans a final score correction and leaves a correct row untouched', () => {
    const stale = classifyDisplayGame({ gameId: '21718193', analytics: analytics(), display: display() });
    expect(stale.action).toBe('repair');
    if (stale.action !== 'repair') return;
    expect(stale.game).toMatchObject({
      lifecycle: 'final',
      homeScore: 105,
      visitorScore: 108,
      providerStatus: '3rd Qtr',
      gamesRequestId: 'req-observed',
      firstObservedAt: OBSERVED,
      lastObservedAt: OBSERVED,
      seasonType: 'regular',
      boxCompleteness: 'live_partial',
      boxRequestId: 'box-observed',
    });
    expect(stale.seasonPhase).toBe('IST');
    const done = classifyDisplayGame({ gameId: '21718193', analytics: analytics(), display: stale.game });
    expect(done.action).toBe('untouched');
  });

  it('does not invent a display row, odds, or a provider observation', async () => {
    const store = storeWith(null);
    const result = await reconcileDisplayGames({
      gameIds: ['21718209'],
      loadAnalytics: async () => analytics({ gameId: '21718209', etDate: '2026-11-29', seasonPhase: 'REGULAR' }),
      store,
    });
    expect(result.mode).toBe('dry-run');
    expect(result.writes).toBe(0);
    expect(result.decisions[0]).toMatchObject({
      action: 'missing_display',
      reason: 'no archived scoreboard observation',
    });
    expect(store.games.size).toBe(0);
    expect(store.odds.size).toBe(0);
  });

  it('reports missing analytics and a team-identity conflict without writing', () => {
    expect(classifyDisplayGame({ gameId: '21718193', analytics: null, display: display() }).action).toBe('missing_source');
    expect(
      classifyDisplayGame({
        gameId: '21718193',
        analytics: analytics({ status: '2026-11-27T23:00:00Z' }),
        display: display(),
      }).action
    ).toBe('not_final');
    expect(
      classifyDisplayGame({
        gameId: '21718193',
        analytics: analytics({ homeTeamId: '99' }),
        display: display(),
      }).action
    ).toBe('identity_conflict');
  });

  it('refuses execute without the manifest authorization and without admission', async () => {
    const store = storeWith(display());
    const ids = ['21718193'];
    const unauthorized = await reconcileDisplayGames({
      mode: 'execute',
      gameIds: ids,
      login: 'court_context_ingestion',
      loadAnalytics: async () => analytics(),
      store,
    });
    expect(unauthorized.status).toBe('rejected');
    expect(store.games.get('21718193')?.lifecycle).toBe('live');

    const authorization = displayReconciliationAuthorization(ids);
    const denied = await reconcileDisplayGames({
      mode: 'execute',
      gameIds: ids,
      authorization,
      env: { [DISPLAY_RECONCILIATION_AUTHORIZATION_ENV]: authorization },
      login: 'court_context_ingestion',
      boundBytes: 8192,
      loadAnalytics: async () => analytics(),
      store,
      admit: async () => ({ allowed: false, reason: 'operating target leaves no room' }),
    });
    expect(denied.status).toBe('storage_denied');
    expect(denied.writes).toBe(0);
    expect(store.games.get('21718193')?.homeScore).toBe(49);
    expect(store.lines.get('21718193')).toHaveLength(1);
  });

  it('applies one correction, keeps the partial lines, and does nothing on the second run', async () => {
    const store = storeWith(display());
    const ids = ['21718193'];
    const authorization = displayReconciliationAuthorization(ids);
    const env = { [DISPLAY_RECONCILIATION_AUTHORIZATION_ENV]: authorization };
    const applied = await reconcileDisplayGames({
      mode: 'execute',
      gameIds: ids,
      authorization,
      env,
      login: 'court_context_ingestion.project',
      boundBytes: 8192,
      loadAnalytics: async () => analytics(),
      store,
      admit: async () => ({ allowed: true, reason: 'reserved' }),
    });
    expect(applied).toMatchObject({ status: 'applied', writes: 1 });
    expect(store.games.get('21718193')).toMatchObject({
      lifecycle: 'final',
      homeScore: 105,
      visitorScore: 108,
      providerStatus: '3rd Qtr',
      gamesRequestId: 'req-observed',
      lastObservedAt: OBSERVED,
    });
    expect(store.lines.get('21718193')?.[0].pts).toBe(8);
    expect(store.odds.size).toBe(0);
    const again = await reconcileDisplayGames({
      mode: 'execute',
      gameIds: ids,
      authorization,
      env,
      login: 'court_context_ingestion',
      boundBytes: 8192,
      loadAnalytics: async () => analytics(),
      store,
      admit: async () => {
        throw new Error('admission should not run when nothing is repaired');
      },
    });
    expect(again).toMatchObject({ status: 'applied', writes: 0 });
    expect(again.decisions[0].action).toBe('untouched');
  });
});
