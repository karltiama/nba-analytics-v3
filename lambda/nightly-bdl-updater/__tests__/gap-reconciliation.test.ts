import { describe, expect, it } from 'vitest';
import {
  AUTOMATIC_RECONCILIATION_ENV,
  ESSENTIAL_PARTICIPANTS_PER_TEAM,
  GAP_CANDIDATE_SQL,
  GAP_DEADLINE_RESERVE_MS,
  GAP_LOOKBACK_DAYS,
  GAP_MAX_CANDIDATES,
  GAP_MAX_GAMES_PER_INVOCATION,
  automaticReconciliationEnabled,
  buildScheduledRecoveryPlan,
  candidateFromRow,
  classifyProviderCandidate,
  essentialCountingComplete,
  fitCertifiedWindow,
  orderGapCandidates,
  reconciliationPastDeadline,
  runAutomaticGapReconciliation,
  scheduledRecoveryEvent,
  takeStoredWindow,
  type ConfirmedFinal,
  type GapCandidate,
} from '../gap-reconciliation';
import type { ProviderGame } from '../recovery-select';

const env = { INGESTION_SEASON_START_YEAR: '2026' };

function candidate(overrides: Partial<GapCandidate> = {}): GapCandidate {
  return {
    gameId: 21718100,
    etDate: '2026-10-21',
    startTime: '2026-10-22T00:00:00.000Z',
    status: 'Final',
    seasonPhase: 'REGULAR',
    homeTeamId: '10',
    awayTeamId: '20',
    homeParticipants: 0,
    awayParticipants: 0,
    playerLogCount: 0,
    teamCountingRows: 0,
    atLookbackEdge: false,
    kind: 'final_missing_player_logs',
    ...overrides,
  };
}

function provider(overrides: Partial<ProviderGame> = {}): ProviderGame {
  return {
    id: 21718100,
    season: 2026,
    date: '2026-10-21',
    datetime: '2026-10-22T00:00:00.000Z',
    status: 'Final',
    home_team_score: 110,
    visitor_team_score: 101,
    home_team: { id: 10 },
    visitor_team: { id: 20 },
    ...overrides,
  };
}

describe('automatic gap rules', () => {
  it('stays disabled unless the flag is exactly 1', () => {
    expect(automaticReconciliationEnabled({})).toBe(false);
    expect(automaticReconciliationEnabled({ [AUTOMATIC_RECONCILIATION_ENV]: '0' })).toBe(false);
    expect(automaticReconciliationEnabled({ [AUTOMATIC_RECONCILIATION_ENV]: 'true' })).toBe(false);
    expect(automaticReconciliationEnabled({ [AUTOMATIC_RECONCILIATION_ENV]: '1' })).toBe(true);
  });

  it('does not treat one player log or a single team row as complete', () => {
    expect(ESSENTIAL_PARTICIPANTS_PER_TEAM).toBe(5);
    expect(
      essentialCountingComplete({ status: 'Final', homeParticipants: 1, awayParticipants: 0, teamCountingRows: 2 })
    ).toBe(false);
    expect(
      essentialCountingComplete({ status: 'Final', homeParticipants: 8, awayParticipants: 8, teamCountingRows: 1 })
    ).toBe(false);
    expect(
      essentialCountingComplete({ status: 'Final', homeParticipants: 5, awayParticipants: 5, teamCountingRows: 2 })
    ).toBe(true);
    expect(
      essentialCountingComplete({ status: 'In Progress', homeParticipants: 8, awayParticipants: 8, teamCountingRows: 2 })
    ).toBe(false);
    const partial = candidateFromRow({
      game_id: '21718100',
      et_date: '2026-10-21',
      start_time: '2026-10-22T00:00:00.000Z',
      status: 'Final',
      season_phase: 'IST',
      home_team_id: '10',
      away_team_id: '20',
      home_participants: 1,
      away_participants: 0,
      player_log_count: 1,
      team_counting_rows: 2,
    });
    expect(partial?.kind).toBe('final_partial_player_logs');
    expect(
      candidateFromRow({
        game_id: '21718100',
        et_date: '2026-10-21',
        status: 'Final',
        home_participants: 5,
        away_participants: 5,
        player_log_count: 10,
        team_counting_rows: 2,
      })
    ).toBeNull();
  });

  it('keeps the candidate query on indexed current-season counting stats', () => {
    expect(GAP_CANDIDATE_SQL).toContain('automatic-statistical-gap-candidates');
    expect(GAP_CANDIDATE_SQL).toContain('g.season = $1');
    expect(GAP_CANDIDATE_SQL).toContain('g.start_time >=');
    expect(GAP_CANDIDATE_SQL).toContain('g.start_time <');
    expect(GAP_CANDIDATE_SQL).toContain(`$2::int + 1`);
    expect(GAP_CANDIDATE_SQL).toContain('make_interval(mins => $3::int)');
    expect(GAP_CANDIDATE_SQL).toContain("<> 'PRESEASON'");
    expect(GAP_CANDIDATE_SQL).toContain('home_participants >= 5');
    expect(GAP_CANDIDATE_SQL).toContain('team_counting_rows = 2');
    expect(GAP_CANDIDATE_SQL).toContain('limit $5');
    expect(GAP_CANDIDATE_SQL).not.toMatch(/bbref|player_period|period_scores|pace/);
    expect(GAP_LOOKBACK_DAYS).toBe(14);
    expect(GAP_MAX_CANDIDATES).toBe(48);
    expect(GAP_MAX_GAMES_PER_INVOCATION).toBe(14);
  });

  it('classifies live, delayed, postponed, cancelled, rescheduled, and NBA Cup games before a write', () => {
    expect(classifyProviderCandidate(candidate({ status: 'Scheduled' }), [provider({ status: 'In Progress' })]).lifecycle).toBe(
      'live'
    );
    expect(classifyProviderCandidate(candidate(), [provider({ status: 'Delayed' })]).lifecycle).toBe('delayed');
    expect(classifyProviderCandidate(candidate(), [provider({ status: 'Postponed' })]).lifecycle).toBe('postponed');
    expect(classifyProviderCandidate(candidate(), [provider({ status: 'Cancelled' })]).lifecycle).toBe('cancelled');
    const moved = classifyProviderCandidate(candidate(), [provider({ status: 'Scheduled', date: '2026-10-23' })]);
    expect(moved.lifecycle).toBe('rescheduled');
    expect(moved.writable).toBeNull();
    const movedFinal = classifyProviderCandidate(candidate(), [provider({ date: '2026-10-22' })]);
    expect(movedFinal.lifecycle).toBe('rescheduled_final');
    expect(movedFinal.writable?.etDate).toBe('2026-10-22');
    const cup = classifyProviderCandidate(candidate(), [provider({ ist_stage: 'Finals' })]);
    expect(cup.lifecycle).toBe('ineligible');
    expect(cup.reason).toBe('nba_cup_final');
    const ist = classifyProviderCandidate(candidate({ seasonPhase: 'IST' }), [provider({ ist_stage: 'group' })]);
    expect(ist.writable?.gameId).toBe(21718100);
  });

  it('examines an incomplete final before an older postponed game', () => {
    const postponed = candidate({ gameId: 1, etDate: '2026-10-21', status: 'Postponed', kind: 'past_tip_not_final' });
    const missing = candidate({ gameId: 2, etDate: '2026-10-24', kind: 'final_missing_player_logs' });
    expect(orderGapCandidates([postponed, missing]).map((game) => game.gameId)).toEqual([2, 1]);
  });

  it('does not continue after an ambiguous write', async () => {
    const calls: number[][] = [];
    const report = await runAutomaticGapReconciliation({
      env,
      seasonStartYear: 2026,
      regularSeasonOpen: '2026-10-20',
      nowMs: Date.now(),
      deadlineMs: Date.now() + 120_000,
      query: async () => ({
        rows: [
          {
            game_id: '21718100',
            et_date: '2026-10-21',
            start_time: '2026-10-22T00:00:00.000Z',
            status: 'Final',
            season_phase: 'REGULAR',
            home_team_id: '10',
            away_team_id: '20',
            home_participants: 0,
            away_participants: 0,
            player_log_count: 0,
            team_counting_rows: 0,
            at_lookback_edge: false,
          },
        ],
      }),
      tryLock: async () => true,
      unlock: async () => {},
      preflight: async () => ({
        games: [
          {
            id: 21718100,
            season: 2026,
            date: '2026-10-21',
            datetime: '2026-10-22T00:00:00.000Z',
            status: 'Final',
            home_team_score: 90,
            visitor_team_score: 88,
            home_team: { id: 10 },
            visitor_team: { id: 20 },
          },
        ],
        pages: 1,
      }),
      recover: async (plan) => {
        calls.push([...plan.gameIds]);
        return {
          statusCode: 500,
          body: {
            ambiguous: true,
            writesCommitted: false,
            reservationReleased: false,
            reason: 'recovery write outcome is ambiguous because rollback did not complete',
          },
        };
      },
    });
    expect(calls).toEqual([[21718100]]);
    expect(report.outcome).toBe('ambiguous');
    expect(report.writeBatches).toBe(1);
    expect(report.recoveredGameIds).toEqual([]);
  });

  it('keeps a postponed game from occupying the only recovery slot', () => {
    const postponed = candidate({ gameId: 1, etDate: '2026-10-21', status: 'Postponed', kind: 'past_tip_not_final' });
    const later = candidate({ gameId: 2, etDate: '2026-10-24' });
    const first = takeStoredWindow([postponed, later], 0);
    expect(first?.games.map((game) => game.gameId)).toEqual([1]);
    const second = takeStoredWindow([postponed, later], first?.nextIndex ?? 0);
    expect(second?.games.map((game) => game.gameId)).toEqual([2]);
  });

  it('defers provider finals that do not fit one certified two-day batch', () => {
    const games: ConfirmedFinal[] = [
      { gameId: 1, etDate: '2026-10-21', homeTeamId: 10, awayTeamId: 20, homeScore: 1, awayScore: 0, lifecycle: 'provider_final', seasonPhaseHint: 'REGULAR' },
      { gameId: 2, etDate: '2026-10-24', homeTeamId: 10, awayTeamId: 20, homeScore: 1, awayScore: 0, lifecycle: 'provider_final', seasonPhaseHint: 'REGULAR' },
    ];
    const fitted = fitCertifiedWindow(games);
    expect(fitted.selected.map((game) => game.gameId)).toEqual([1]);
    expect(fitted.deferred.map((game) => game.gameId)).toEqual([2]);
  });

  it('stops a dense window before the physical bound exceeds 2000000 bytes', () => {
    const games: ConfirmedFinal[] = Array.from({ length: 10 }, (_, index) => ({
      gameId: 21718100 + index,
      etDate: index < 5 ? '2026-10-21' : '2026-10-22',
      homeTeamId: 10,
      awayTeamId: 20,
      homeScore: 1,
      awayScore: 0,
      lifecycle: 'provider_final' as const,
      seasonPhaseHint: 'REGULAR',
    }));
    const fitted = fitCertifiedWindow(games);
    expect(fitted.selected).toHaveLength(9);
    expect(fitted.deferred.map((game) => game.gameId)).toEqual([21718109]);
  });

  it('builds the scheduled manifest from confirmed games and ignores an external event', () => {
    const plan = buildScheduledRecoveryPlan(
      [
        {
          gameId: 21718102,
          etDate: '2026-10-22',
          homeTeamId: 10,
          awayTeamId: 20,
          homeScore: 90,
          awayScore: 88,
          lifecycle: 'provider_final',
          seasonPhaseHint: 'REGULAR',
        },
      ],
      env
    );
    expect(plan.gameIds).toEqual([21718102]);
    expect(plan.expected[0]).toMatchObject({ homeScore: 90, awayScore: 88 });
    const internal = scheduledRecoveryEvent(plan);
    expect(internal.recovery.origin).toBe('scheduled_reconciliation');
    expect(internal.recovery).not.toHaveProperty('authorization');
    expect(reconciliationPastDeadline(1_000, 1_000 + GAP_DEADLINE_RESERVE_MS - 1)).toBe(true);
  });

  it('reports a shrinking backlog only after a committed recovery', async () => {
    const calls: number[][] = [];
    const report = await runAutomaticGapReconciliation({
      env,
      seasonStartYear: 2026,
      regularSeasonOpen: '2026-10-20',
      nowMs: 1_000,
      query: async () => ({
        rows: [
          {
            game_id: '21718100',
            et_date: '2026-10-21',
            start_time: '2026-10-22T00:00:00.000Z',
            status: 'Final',
            season_phase: 'REGULAR',
            home_team_id: '10',
            away_team_id: '20',
            home_participants: 0,
            away_participants: 0,
            player_log_count: 0,
            team_counting_rows: 0,
            at_lookback_edge: false,
          },
        ],
      }),
      tryLock: async () => true,
      unlock: async () => {},
      preflight: async () => ({ games: [provider()], pages: 1 }),
      recover: async (plan) => {
        calls.push(plan.gameIds);
        return { statusCode: 200, body: { writesCommitted: true, committedGameIds: plan.gameIds } };
      },
    });
    expect(calls).toEqual([[21718100]]);
    expect(report.outcome).toBe('recovered');
    expect(report.success).toBe(true);
    expect(report.backlogDirection).toBe('shrinking');
    expect(report.failureVisible).toBe(false);
  });
});
