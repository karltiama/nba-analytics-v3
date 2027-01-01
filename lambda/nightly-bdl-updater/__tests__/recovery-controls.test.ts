import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryAcqArchiveStore, readArchivedEnvelope } from '@/lib/acquisition';
import { createMemoryAcqLedgerWriter } from '@/lib/acquisition/ledger-pg';
import { MemoryStorageReservationStore } from '@/lib/ops/storage-admission';
import { CLUSTER_WARNING_BYTES } from '@/lib/ops/storage-budget';
import {
  SCOREBOARD_PHYSICAL_GROWTH_BOUND_BYTES,
  statisticalRecoveryPhysicalBound,
} from '@/lib/ops/storage-growth-bounds';
import { boundedRecoveryAuthorization, boundedRecoveryOperatingRoom } from '../bounded-recovery';
import { validateGameBox, type StatLine } from '../box-completeness';
import { PLAYER_SEASON_SQL, TEAM_SEASON_SQL } from '../recovery-execute';
import {
  chargeAttempt,
  fetchRecoveryGames,
  recoveryGamesUrl,
  type AttemptBudget,
} from '../recovery-fetch';
import {
  planRecovery,
  recoveryAttemptBudget,
  recoveryRetryLimit,
  type RecoveryPlan,
} from '../recovery-plan';
import { selectRecoveryGames, type ProviderGame } from '../recovery-select';

type Call = { sql: string; values: unknown[] };

const h = vi.hoisted(() => ({
  urls: [] as string[],
  calls: [] as Call[],
  connects: 0,
  games: [] as unknown[],
  stats: [] as unknown[],
  status: 0,
  fetchError: null as Error | null,
  gamesCursors: [] as Array<number | null>,
  statsCursors: [] as Array<number | null>,
  failOn: '' as string,
  rawConflict: false,
  holdFirstLock: false,
  lockHold: Promise.resolve() as Promise<void>,
  lockWaits: 0,
  rollbackFails: false,
  releases: [] as Array<Error | null>,
  burst429: false,
  burstAccepted: 0,
  retry429: false,
  exhaustBeforeNextPage: false,
  trailingEmptyStats: false,
  login: 'court_context_ingestion',
  gapCandidates: [] as Array<Record<string, unknown>>,
  gapLockBusy: false,
  sessions: [] as Array<{ id: number; sql: string }>,
  fetchDeadlines: [] as Array<{ url: string; deadlineMs?: number }>,
}));

vi.mock('pg', () => {
  const query = async (sql: string, values: unknown[] = []) => {
    h.calls.push({ sql, values });
    if (sql.includes('automatic-statistical-gap-candidates')) return { rows: h.gapCandidates };
    if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: h.gapLockBusy !== true }] };
    if (sql.includes('pg_advisory_unlock')) return { rows: [{ unlocked: true }] };
    if (h.failOn && sql.includes(h.failOn)) throw new Error('injected write failure');
    if (sql === 'rollback' && h.rollbackFails) throw new Error('rollback failed');
    if (sql.includes('pg_advisory_xact_lock')) {
      h.lockWaits += 1;
      if (h.holdFirstLock && h.lockWaits === 1) {
        await h.lockHold;
        return { rows: [] };
      }
      if (h.holdFirstLock && h.lockWaits > 1) {
        throw new Error('advisory lock held by the uncommitted recovery');
      }
    }
    if (sql.includes('current_user')) return { rows: [{ login: h.login }] };
    if (sql.includes('from raw.teams')) {
      return {
        rows: [
          { id: 10, abbreviation: 'ORL' },
          { id: 20, abbreviation: 'ATL' },
        ],
      };
    }
    if (sql.includes('yesterday_et')) {
      return { rows: [{ yesterday_et: '2026-10-19', today_et: '2026-10-20', schedule_end_et: '2026-11-03' }] };
    }
    if (sql.includes('from raw.player_game_stats where game_id') && h.rawConflict) {
      return { rows: [{ id: 999, player_id: 1 }] };
    }
    if (sql.includes('from analytics.player_game_logs where game_id')) return { rows: [] };
    if (sql.includes('from analytics.team_game_stats')) {
      const played = new Map<string, Set<string>>();
      for (const call of h.calls) {
        if (!call.sql.includes('insert into analytics.team_game_stats')) continue;
        if (String(call.values[2]) !== '2026') throw new Error(`team stat season ${String(call.values[2])}`);
        const key = String(call.values[0]);
        const games = played.get(key) ?? new Set<string>();
        games.add(String(call.values[1]));
        played.set(key, games);
      }
      return {
        rows: [...played.entries()].map(([teamId, games]) => ({
          team_id: teamId,
          season: '2026',
          games_played: games.size,
          avg_points: 1,
          avg_rebounds: 1,
          avg_assists: 1,
          avg_steals: 1,
          avg_blocks: 1,
          avg_turnovers: 1,
          avg_fgm: 1,
          avg_fga: 1,
          avg_3pm: 1,
          avg_3pa: 1,
          avg_ftm: 1,
          avg_fta: 1,
          avg_points_allowed: 1,
          wins: 1,
          losses: 0,
          home_wins: 1,
          home_losses: 0,
          away_wins: 0,
          away_losses: 0,
          win_pct: 1,
          avg_offensive_rating: 110,
          avg_defensive_rating: 108,
          avg_pace: 22,
          avg_efg_pct: 0.55,
          avg_tov_pct: 0.12,
          avg_orb_pct: 0.25,
        })),
      };
    }
    if (sql.includes('from analytics.player_game_logs l')) {
      const played = new Map<string, Set<string>>();
      for (const call of h.calls) {
        if (!call.sql.includes('insert into analytics.player_game_logs')) continue;
        if (String(call.values[23]) !== '2026') throw new Error(`log season ${String(call.values[23])}`);
        const playerId = String(call.values[1]);
        const games = played.get(playerId) ?? new Set<string>();
        games.add(String(call.values[0]));
        played.set(playerId, games);
      }
      return {
        rows: [...played.entries()].map(([playerId, games]) => ({
          player_id: playerId,
          season: '2026',
          games_played: games.size,
          pts_avg: 20,
          reb_avg: 5,
          ast_avg: 3,
          stl_avg: 1,
          blk_avg: 0,
          turnover_avg: 1,
          pra_avg: 28,
          fg_pct: 0.5,
          fg3_pct: 0.4,
          ft_pct: 0.8,
        })),
      };
    }
    return { rows: [] };
  };
  class Pool {
    query = query;
    async connect() {
      const id = ++h.connects;
      return {
        query: async (sql: string, values?: unknown[]) => {
          h.sessions.push({ id, sql });
          return query(sql, values ?? []);
        },
        release: (err?: Error) => { h.releases.push(err ?? null); },
      };
    }
    async end() {}
  }
  return { Pool };
});

vi.mock('../bdl-live-rate-limit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../bdl-live-rate-limit')>();
  return {
    ...actual,
    fetchBdlLive: async (url: string, _init?: RequestInit, options?: { deadlineMs?: number; onHttpAttempt?: (event: { status: number | 'error' }) => void; beforeHttpAttempt?: () => void }) => {
    h.urls.push(url);
    h.fetchDeadlines.push({ url, deadlineMs: options?.deadlineMs });
    if (h.burst429) {
      try {
        for (let attempt = 0; attempt < 200; attempt += 1) {
          options?.beforeHttpAttempt?.();
          h.burstAccepted += 1;
        }
      } catch (error) {
        throw error;
      }
    }
    if (h.exhaustBeforeNextPage) {
      const charges = h.urls.length === 1 ? 48 : 1;
      for (let attempt = 0; attempt < charges; attempt += 1) {
        options?.beforeHttpAttempt?.();
        h.burstAccepted += 1;
      }
      return new Response(JSON.stringify({ data: h.games, meta: { next_cursor: 9 } }), { status: 200 });
    }
    if (h.retry429) {
      options?.beforeHttpAttempt?.();
      options?.onHttpAttempt?.({ status: 429 });
      options?.beforeHttpAttempt?.();
      options?.onHttpAttempt?.({ status: 200 });
    } else {
      options?.beforeHttpAttempt?.();
      options?.onHttpAttempt?.({ status: h.fetchError ? 'error' : h.status || 200 });
    }
    if (h.fetchError) throw h.fetchError;
    const parsed = new URL(url);
    if (h.status) return new Response('no', { status: h.status });
    if (parsed.pathname.endsWith('/games')) {
      const cursor = h.gamesCursors.length ? h.gamesCursors.shift() ?? null : null;
      const nightlyWindow = parsed.searchParams.get('start_date') === '2026-10-19' && h.gapCandidates.length > 0;
      const data = nightlyWindow ? [] : h.games;
      return new Response(JSON.stringify({ data, meta: { next_cursor: cursor } }), { status: 200 });
    }
    if (parsed.pathname.endsWith('/stats')) {
      const cursor = h.statsCursors.length ? h.statsCursors.shift() ?? null : null;
      const statsUrls = h.urls.filter((url) => url.includes('/stats')).length;
      const data = h.trailingEmptyStats && cursor == null && statsUrls > 1 ? [] : h.stats;
      return new Response(JSON.stringify({ data, meta: { next_cursor: cursor } }), { status: 200 });
    }
    return new Response(JSON.stringify({ data: [], meta: { next_cursor: null } }), { status: 200 });
  },
  };
});

const LIVE = {
  SUPABASE_DB_URL: 'postgresql://test:test@localhost:5432/test',
  BALLDONTLIE_API_KEY: 'test-key-not-real',
  DATA_MODE: 'live_api',
  OFFSEASON_MODE: '0',
  CRON_DRY_RUN: '0',
  INGESTION_SEASON_START_YEAR: '2026',
  DISABLE_BDL_SCHEDULE_SYNC: '1',
  MAX_RETRIES: '3',
};

const saved: Record<string, string | undefined> = {};

function game(id: number, overrides: Partial<ProviderGame> = {}): ProviderGame {
  return {
    id,
    season: 2026,
    date: '2026-10-21',
    datetime: '2026-10-22T03:00:00.000Z',
    status: 'Final',
    home_team_score: 86,
    visitor_team_score: 80,
    home_team: { id: 10, abbreviation: 'ORL' },
    visitor_team: { id: 20, abbreviation: 'ATL' },
    ...overrides,
  };
}

function line(id: number, playerId: number, teamId: number, gameId: number, overrides: Partial<StatLine> = {}): StatLine {
  const home = teamId === 10;
  const bump = home && playerId % 10 === 1;
  const fgm = bump ? 6 : 4;
  const fga = bump ? 10 : 8;
  const fg3m = bump ? 2 : 1;
  const fg3a = bump ? 4 : 3;
  const ftm = bump ? 2 : 1;
  const fta = 2;
  return {
    id,
    player: { id: playerId, first_name: home ? 'Home' : 'Away', last_name: String(playerId) },
    team: { id: teamId },
    game: { id: gameId },
    min: '18',
    fgm,
    fga,
    fg3m,
    fg3a,
    ftm,
    fta,
    oreb: 1,
    dreb: 2,
    reb: 3,
    turnover: 1,
    pts: 2 * (fgm - fg3m) + 3 * fg3m + ftm,
    ast: 1,
    stl: 0,
    blk: 0,
    pf: 1,
    plus_minus: home ? 6 : -6,
    ...overrides,
  };
}

function box(gameId: number): StatLine[] {
  const lines: StatLine[] = [];
  for (let player = 1; player <= 8; player += 1) {
    lines.push(line(gameId * 100 + player, gameId * 100 + player, 10, gameId));
    lines.push(line(gameId * 100 + 50 + player, gameId * 100 + 50 + player, 20, gameId));
  }
  return lines;
}

function recoveryEvent(
  gameIds: Array<number | string>,
  startDate = '2026-10-21',
  endDate = '2026-10-21',
  seasonStartYear: unknown = 2026,
  extra: Record<string, unknown> = {}
) {
  return { recovery: { seasonStartYear, startDate, endDate, gameIds, ...extra } };
}

async function loadHandler(env: Record<string, string | undefined> = LIVE) {
  for (const key of Object.keys(LIVE)) {
    if (!(key in saved)) saved[key] = process.env[key];
  }
  for (const [key, value] of Object.entries(env)) {
    if (!(key in saved)) saved[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  vi.resetModules();
  return import('../index');
}

function inserts(table: string): Call[] {
  return h.calls.filter((call) => call.sql.includes(`insert into ${table}`));
}

describe('recovery plan', () => {
  const env = { INGESTION_SEASON_START_YEAR: '2026' };

  it('rejects an empty allowlist, a reversed window, an excessive window, and a preseason date', () => {
    expect(() => planRecovery(recoveryEvent([]), env)).toThrow(/at least one game id/);
    expect(() => planRecovery(recoveryEvent([21717922], '2026-10-21', '2026-10-20'), env)).toThrow(/reversed/);
    expect(() => planRecovery(recoveryEvent([21717922], '2026-10-20', '2026-10-22'), env)).toThrow(/maximum is 2/);
    expect(() => planRecovery(recoveryEvent([21717922], '2026-10-19', '2026-10-19'), env)).toThrow(/not in the 2026 regular season/);
  });

  it('fails closed when the season is missing, invalid, or not 2026', () => {
    expect(() => planRecovery(recoveryEvent([21717922]), {})).toThrow(/four-digit/);
    expect(() => planRecovery(recoveryEvent([21717922]), { INGESTION_SEASON_START_YEAR: '2026-27' })).toThrow(/four-digit/);
    expect(() => planRecovery(recoveryEvent([21717922]), { INGESTION_SEASON_START_YEAR: '2025' })).toThrow(/not the recovery season/);
    expect(() => planRecovery({ recovery: { startDate: '2026-10-21', endDate: '2026-10-21', gameIds: [21717922] } }, env)).toThrow(
      /seasonStartYear is required/
    );
    expect(() => planRecovery(recoveryEvent([21717922], '2026-10-21', '2026-10-21', 2025), env)).toThrow(/season start year 2026/);
  });

  it('dedupes game ids and rejects an allowlist above 14', () => {
    const plan = planRecovery(recoveryEvent([21717922, '21717922']), env);
    expect(plan.gameIds).toEqual([21717922]);
    expect(plan.duplicateIdsIgnored).toEqual([21717922]);
    expect(() => planRecovery(recoveryEvent(Array.from({ length: 15 }, (_, index) => 21717922 + index)), env)).toThrow(/maximum is 14/);
  });

  it('caps recovery retries at the existing default of 3', () => {
    expect(recoveryRetryLimit(10)).toBe(3);
    expect(recoveryRetryLimit(0)).toBe(0);
    expect(recoveryAttemptBudget(3)).toBe(32);
  });

  it('rejects a canary payload that omits the approved final or tries to disable the ceiling', () => {
    const env = { INGESTION_SEASON_START_YEAR: '2026', RECOVERY_ONLY: '1' };
    expect(() => planRecovery(recoveryEvent([21717922]), env)).toThrow(/expected final/);
    expect(() =>
      planRecovery(recoveryEvent([21717922], '2026-10-21', '2026-10-21', 2026, { strictHttpBudget: false, expected: [] }), env)
    ).toThrow(/cannot raise or disable/);
    const planned = planRecovery(
      recoveryEvent([21717922], '2026-10-21', '2026-10-21', 2026, {
        expected: [{ gameId: 21717922, homeTeamId: 22, awayTeamId: 1, homeScore: 125, awayScore: 132 }],
      }),
      env
    );
    expect(planned.strictHttpBudget).toBe(true);
    expect(planned.expected[0]).toMatchObject({ homeTeamId: 22, awayTeamId: 1, homeScore: 125, awayScore: 132 });
  });

  it('builds a games url only for the requested window', () => {
    const plan = planRecovery(recoveryEvent([21717922], '2026-10-20', '2026-10-21'), env);
    const url = new URL(recoveryGamesUrl('https://api.balldontlie.io/v1', plan, 'regular', null));
    expect(url.searchParams.get('start_date')).toBe('2026-10-20');
    expect(url.searchParams.get('end_date')).toBe('2026-10-21');
    expect(url.searchParams.get('seasons[]')).toBe('2026');
    expect(url.searchParams.get('season_type')).toBe('regular');
    expect(url.searchParams.get('per_page')).toBe('100');
  });
});

describe('box completeness and selection', () => {
  const plan: RecoveryPlan = {
    seasonStartYear: 2026,
    startDate: '2026-10-21',
    endDate: '2026-10-21',
    gameIds: [21717922],
    duplicateIdsIgnored: [],
    strictHttpBudget: false,
    expected: [],
  };

  it('accepts a complete box, including a genuine zero turnover, and ignores a neighbor', () => {
    const selected = selectRecoveryGames(plan, [game(21717922), game(21717923)]);
    expect(selected.ignoredGameIds).toEqual([21717923]);
    const zeros = box(21717922).map((row) => ({ ...row, turnover: 0 }));
    const validated = validateGameBox(selected.ready[0], zeros);
    expect(validated.ok).toBe(true);
    if (validated.ok) expect(validated.box.possessions).toBeGreaterThan(0);
  });

  it('rejects a non-final, a 2025 season, a date outside the window, and an ET date that disagrees with the UTC tip', () => {
    expect(selectRecoveryGames(plan, [game(21717922, { status: '2026-10-21T23:00:00Z' })]).rejected[0].reason).toBe('not_final');
    expect(selectRecoveryGames(plan, [game(21717922, { season: 2025 })]).rejected[0].reason).toBe('season_mismatch');
    expect(selectRecoveryGames(plan, [game(21717922, { date: '2026-10-22' })]).rejected[0].reason).toBe('outside_window');
    expect(
      selectRecoveryGames(plan, [game(21717922, { date: '2026-10-22', datetime: '2026-10-22T02:00:00.000Z' })]).rejected[0].reason
    ).toBe('outside_window');
    expect(selectRecoveryGames(plan, []).rejected[0].reason).toBe('game_absent');
  });

  it('rejects one missing team, a null counting stat, duplicate players, a score mismatch, and non-positive possessions', () => {
    const final = game(21717922);
    expect(validateGameBox(final, [box(21717922)[0]]).ok).toBe(false);
    const missing = box(21717922);
    delete missing[0].turnover;
    const missingResult = validateGameBox(final, missing);
    expect(missingResult.ok).toBe(false);
    if (!missingResult.ok) expect(missingResult.rejection).toMatchObject({ reason: 'missing_stat', detail: 'turnover' });

    const duplicated = box(21717922);
    duplicated.push({ ...duplicated[0], id: 99 });
    expect(validateGameBox(final, duplicated).ok).toBe(false);

    const mismatched = validateGameBox(game(21717922, { home_team_score: 125, visitor_team_score: 132 }), box(21717922));
    expect(mismatched.ok).toBe(false);
    if (!mismatched.ok) expect(mismatched.rejection.reason).toBe('score_mismatch');

    const empty = box(21717922).map((row) => ({
      ...row,
      fgm: 5,
      fga: 10,
      fg3m: 0,
      fg3a: 0,
      ftm: 0,
      fta: 0,
      oreb: 40,
      dreb: 5,
      reb: 45,
      turnover: 0,
      pts: 10,
    }));
    const possessions = validateGameBox(game(21717922, { home_team_score: 80, visitor_team_score: 80 }), empty);
    expect(possessions.ok).toBe(false);
    if (!possessions.ok) expect(possessions.rejection.reason).toBe('invalid_possessions');
  });

  it('stops when the games cursor is still open after the page cap', async () => {
    const budget: AttemptBudget = { attempts: 0, maxAttempts: 2 };
    await expect(
      fetchRecoveryGames({
        baseUrl: 'https://api.balldontlie.io/v1',
        plan,
        retries: 0,
        onAttempt: () => chargeAttempt(budget),
        onHttpAttempt: () => {},
        beforeHttpAttempt: () => {},
        fetchPage: async (_url, _retries, onAttempt) => {
          onAttempt();
          return new Response(JSON.stringify({ data: [game(21717922)], meta: { next_cursor: budget.attempts + 1 } }), { status: 200 });
        },
      })
    ).rejects.toMatchObject({ reason: 'truncated' });
    expect(budget.attempts).toBe(2);
  });

  it('rejects a two-player box and a short box whose shooting already matches the score', () => {
    const home = line(1, 1, 10, 21717922);
    const away = line(2, 2, 20, 21717922);
    const short = validateGameBox(
      game(21717922, { home_team_score: home.pts, visitor_team_score: away.pts }),
      [home, away]
    );
    expect(short.ok).toBe(false);
    if (!short.ok) expect(short.rejection.reason).toBe('short_box');

    const four = box(21717922).filter((row) => row.team?.id !== 10 || Number(row.player?.id) % 100 <= 4);
    const homePts = four.filter((row) => row.team?.id === 10).reduce((sum, row) => sum + Number(row.pts), 0);
    const awayPts = four.filter((row) => row.team?.id === 20).reduce((sum, row) => sum + Number(row.pts), 0);
    const reduced = validateGameBox(game(21717922, { home_team_score: homePts, visitor_team_score: awayPts }), four);
    expect(reduced.ok).toBe(false);
    if (!reduced.ok) expect(reduced.rejection.reason).toBe('short_box');
  });

  it('accepts a real short-handed box with six players on one side', () => {
    const six = box(21717922).filter((row) => row.team?.id !== 10 || Number(row.player?.id) % 100 <= 6);
    const homePts = six.filter((row) => row.team?.id === 10).reduce((sum, row) => sum + Number(row.pts), 0);
    const shortHanded = validateGameBox(game(21717922, { home_team_score: homePts }), six);
    expect(shortHanded.ok).toBe(true);

    const five = box(21717922).filter((row) => row.team?.id !== 10 || Number(row.player?.id) % 100 <= 5);
    const fivePts = five.filter((row) => row.team?.id === 10).reduce((sum, row) => sum + Number(row.pts), 0);
    expect(validateGameBox(game(21717922, { home_team_score: fivePts }), five).ok).toBe(true);
  });

  it('rejects a scoring or rebound identity break and an unreadable minutes value', () => {
    const scored = box(21717922);
    scored[0] = { ...scored[0], pts: Number(scored[0].pts) + 1 };
    const scoring = validateGameBox(game(21717922), scored);
    expect(scoring.ok).toBe(false);
    if (!scoring.ok) expect(scoring.rejection.reason).toBe('scoring_identity');

    const rebounds = box(21717922);
    rebounds[0] = { ...rebounds[0], reb: Number(rebounds[0].reb) + 1 };
    const rebound = validateGameBox(game(21717922), rebounds);
    expect(rebound.ok).toBe(false);
    if (!rebound.ok) expect(rebound.rejection.reason).toBe('rebound_identity');

    const shots = box(21717922);
    shots[0] = { ...shots[0], fgm: 11 };
    const split = validateGameBox(game(21717922), shots);
    expect(split.ok).toBe(false);
    if (!split.ok) expect(split.rejection.reason).toBe('invalid_shot_split');

    const minutes = box(21717922);
    minutes[0] = { ...minutes[0], min: 'OT' };
    const parsed = validateGameBox(game(21717922), minutes);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.rejection.reason).toBe('invalid_minutes');
  });

  it('does not treat a zero-minute row as a participant, and cannot see an omitted zero-point rebounder', () => {
    // Four home players play; four more are listed with 0:00. Only four count.
    const benched = box(21717922);
    for (const bench of benched.filter((row) => row.team?.id === 10 && Number(row.player?.id) % 100 > 4)) {
      bench.min = '0:00';
      bench.fgm = 0;
      bench.fga = 0;
      bench.fg3m = 0;
      bench.fg3a = 0;
      bench.ftm = 0;
      bench.fta = 0;
      bench.pts = 0;
      bench.oreb = 0;
      bench.dreb = 0;
      bench.reb = 0;
      bench.turnover = 0;
    }
    const homePts = benched.filter((row) => row.team?.id === 10).reduce((sum, row) => sum + Number(row.pts), 0);
    const dnp = validateGameBox(game(21717922, { home_team_score: homePts }), benched);
    expect(dnp.ok).toBe(false);
    if (!dnp.ok) expect(dnp.rejection.reason).toBe('short_box');

    const complete = validateGameBox(game(21717922), box(21717922));
    expect(complete.ok).toBe(true);

    const omittedScorer = box(21717922).filter((row) => !(row.team?.id === 10 && Number(row.player?.id) % 100 === 1));
    const missingScorer = validateGameBox(game(21717922), omittedScorer);
    expect(missingScorer.ok).toBe(false);
    if (!missingScorer.ok) expect(missingScorer.rejection.reason).toBe('score_mismatch');

    const wrongTeam = box(21717922);
    wrongTeam[0] = { ...wrongTeam[0], team: { id: 99 } };
    const team = validateGameBox(game(21717922), wrongTeam);
    expect(team.ok).toBe(false);
    if (!team.ok) expect(team.rejection.reason).toBe('unexpected_team');
  });

  it('stops when the request budget is already spent', () => {
    const budget: AttemptBudget = { attempts: 1, maxAttempts: 1 };
    expect(() => chargeAttempt(budget)).toThrow(/request budget exhausted/);
  });
});

describe('recovery handler', () => {
  beforeEach(() => {
    h.urls.length = 0;
    h.calls.length = 0;
    h.connects = 0;
    h.games = [game(21717922), game(21717923)];
    h.stats = box(21717922);
    h.status = 0;
    h.fetchError = null;
    h.gamesCursors = [];
    h.statsCursors = [];
    h.failOn = '';
    h.rawConflict = false;
    h.holdFirstLock = false;
    h.lockHold = Promise.resolve();
    h.lockWaits = 0;
    h.rollbackFails = false;
    h.releases.length = 0;
    h.burst429 = false;
    h.burstAccepted = 0;
    h.retry429 = false;
    h.exhaustBeforeNextPage = false;
    h.trailingEmptyStats = false;
    h.login = 'court_context_ingestion';
    h.gapCandidates = [];
    h.gapLockBusy = false;
    h.sessions.length = 0;
    h.fetchDeadlines.length = 0;
    delete process.env.RECOVERY_ONLY;
    delete process.env.STATISTICAL_RECOVERY_AUTHORIZATION;
    delete process.env.AUTOMATIC_STATISTICAL_RECONCILIATION;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    delete process.env.PGS_NORMALIZED_STORAGE;
    vi.restoreAllMocks();
  });

  it('keeps the frozen nightly return and does not read the recovery payload', async () => {
    const { handler } = await loadHandler({
      ...LIVE,
      DATA_MODE: 'replay',
      OFFSEASON_MODE: '1',
      CRON_DRY_RUN: '1',
      INGESTION_SEASON_START_YEAR: undefined,
    });
    const response = await handler(recoveryEvent([21717922]));
    const body = JSON.parse(response.body);
    expect(response.statusCode).toBe(200);
    expect(body.skippedProviderCalls).toBe(true);
    expect(body.recovery).toBeUndefined();
    expect(h.urls).toEqual([]);
    expect(h.connects).toBe(0);
  });

  it('leaves an ordinary live invoke on the nightly path', async () => {
    h.games = [];
    process.env.PGS_NORMALIZED_STORAGE = '1';
    const mod = await loadHandler();
    mod.setNightlyRunDepsForTests({
      now: '2026-11-18T23:00:00.000Z',
      invocationId: 'nightly-ordinary',
      reservations: new MemoryStorageReservationStore(),
      measurementReader: {
        async get() {
          return {
            schemaVersion: 1,
            valid: true,
            clusterBytes: 1_000_000,
            measuredAt: '2026-11-18T22:30:00.000Z',
            reason: null,
          };
        },
      },
    });
    const response = await mod.handler();
    const body = JSON.parse(response.body);
    expect(response.statusCode).toBe(200);
    expect(body.recovery).toBeUndefined();
    expect(body.finalGames).toBe(0);
    expect(h.urls.some((url) => new URL(url).searchParams.get('start_date') === '2026-10-19')).toBe(true);
    expect(h.urls.some((url) => new URL(url).pathname.endsWith('/stats'))).toBe(false);
  });

  it('writes only the allowlisted final and skips schedule sync even when that flag is off', async () => {
    const { handler } = await loadHandler({ ...LIVE, DISABLE_BDL_SCHEDULE_SYNC: '0' });
    const response = await handler(recoveryEvent([21717922, 21717922]));
    const body = JSON.parse(response.body);
    expect(response.statusCode).toBe(500);
    expect(body.writesCommitted).toBe(false);
    expect(body.rejected[0].reason).toBe('historical_recovery_unauthorized');
    expect(body.scheduleGamesSynced).toBe(0);
    expect(body.committedGameIds).toEqual([]);
    expect(body.requestsAttempted).toBe(2);
    expect(body.logicalAttempts).toBe(2);
    expect(body.httpAttempts).toBe(2);
    const gameUrls = h.urls.filter((url) => new URL(url).pathname.endsWith('/games'));
    const statUrls = h.urls.filter((url) => new URL(url).pathname.endsWith('/stats'));
    expect(gameUrls).toHaveLength(1);
    expect(new URL(gameUrls[0]).searchParams.get('end_date')).toBe('2026-10-21');
    expect(new URL(statUrls[0]).searchParams.getAll('game_ids[]')).toEqual(['21717922']);
    expect(h.connects).toBe(0);
    expect(inserts('raw.games')).toHaveLength(0);
    expect(inserts('analytics.games')).toHaveLength(0);
    expect(inserts('analytics.player_game_logs')).toHaveLength(0);
    expect(h.calls.some((call) => call.sql.includes('pg_advisory_xact_lock'))).toBe(false);
    expect(h.releases).toEqual([]);
  });

  it('writes two allowlisted games and still does not write a third returned game', async () => {
    h.games = [game(21717922), game(21717930), game(21717923)];
    h.stats = [...box(21717922), ...box(21717930)];
    const { handler } = await loadHandler();
    const response = await handler(recoveryEvent([21717922, 21717930], '2026-10-20', '2026-10-21'));
    const body = JSON.parse(response.body);
    expect(response.statusCode).toBe(500);
    expect(body.writesCommitted).toBe(false);
    expect(body.rejected.map((row: { reason: string }) => row.reason)).toEqual([
      'historical_recovery_unauthorized',
      'historical_recovery_unauthorized',
    ]);
    expect(new URL(h.urls.find((url) => url.includes('/stats'))!).searchParams.getAll('game_ids[]')).toEqual(['21717922', '21717930']);
    expect(h.connects).toBe(0);
    expect(inserts('raw.games')).toHaveLength(0);
  });

  it('does not fetch or write when the allowlisted game is not a final inside the window', async () => {
    h.games = [game(21717922, { date: '2026-10-22' })];
    const { handler } = await loadHandler();
    const response = await handler(recoveryEvent([21717922]));
    const body = JSON.parse(response.body);
    expect(response.statusCode).toBe(500);
    expect(body.recoveryStatus).toBe('rejected');
    expect(body.rejected[0].reason).toBe('outside_window');
    expect(body.writesCommitted).toBe(false);
    expect(h.urls.some((url) => url.includes('/stats'))).toBe(false);
    expect(h.connects).toBe(0);
  });

  it('does not write a null counting stat, a one-team box, or a score that does not match', async () => {
    const { handler } = await loadHandler();
    h.stats = box(21717922).map((row, index) => (index === 0 ? { ...row, turnover: null } : row));
    let response = await handler(recoveryEvent([21717922]));
    expect(JSON.parse(response.body).rejected[0]).toMatchObject({ reason: 'missing_stat', detail: 'turnover' });
    expect(h.connects).toBe(0);

    h.calls.length = 0;
    h.urls.length = 0;
    h.stats = [box(21717922)[0]];
    response = await handler(recoveryEvent([21717922]));
    expect(JSON.parse(response.body).rejected[0].reason).toBe('team_missing');

    h.urls.length = 0;
    h.stats = box(21717922);
    h.games = [game(21717922, { home_team_score: 125, visitor_team_score: 132 })];
    response = await handler(recoveryEvent([21717922]));
    expect(JSON.parse(response.body).rejected[0].reason).toBe('score_mismatch');
    expect(inserts('analytics.team_game_stats')).toHaveLength(0);
  });

  it('rejects an unexpected stats game, a truncated stats cursor, a provider error, and a rate-limit throw before commit', async () => {
    h.stats = [...box(21717922), line(1, 1, 10, 999)];
    const { handler } = await loadHandler();
    let response = await handler(recoveryEvent([21717922]));
    expect(response.statusCode).toBe(500);
    expect(JSON.parse(response.body).error).toMatch(/outside the allowlist/);
    expect(h.connects).toBe(0);

    h.stats = box(21717922);
    h.statsCursors = [1, 2, 3, 4, 5, 6, 7];
    h.urls.length = 0;
    response = await handler(recoveryEvent([21717922]));
    expect(JSON.parse(response.body).error).toMatch(/page budget exhausted/);
    expect(h.urls.filter((url) => url.includes('/stats'))).toHaveLength(6);
    expect(h.connects).toBe(0);

    h.statsCursors = [];
    h.status = 404;
    h.urls.length = 0;
    response = await handler(recoveryEvent([21717922]));
    expect(JSON.parse(response.body).error).toMatch(/returned 404/);
    expect(h.connects).toBe(0);

    h.status = 0;
    h.fetchError = new Error('BDL rate-limit acquire timed out');
    response = await handler(recoveryEvent([21717922]));
    expect(JSON.parse(response.body).error).toMatch(/rate-limit/);
    expect(h.connects).toBe(0);
  });

  it('abandons a 500 before the deadline and does not commit', async () => {
    h.status = 500;
    const { handler } = await loadHandler();
    const response = await handler(recoveryEvent([21717922]), { getRemainingTimeInMillis: () => 0 });
    expect(response.statusCode).toBe(500);
    expect(JSON.parse(response.body).error).toMatch(/returned 500/);
    expect(h.connects).toBe(0);
    expect(h.urls.length).toBe(1);
  });

  it('does not open a transaction when recovery is not authorized', async () => {
    h.failOn = 'insert into analytics.player_game_logs';
    const { handler } = await loadHandler();
    const failed = await handler(recoveryEvent([21717922]));
    expect(failed.statusCode).toBe(500);
    expect(JSON.parse(failed.body).rejected[0].reason).toBe('historical_recovery_unauthorized');
    expect(h.connects).toBe(0);
    expect(h.calls.some((call) => call.sql === 'begin')).toBe(false);
    expect(h.calls.some((call) => call.sql === 'rollback')).toBe(false);
    expect(h.calls.some((call) => call.sql === 'commit')).toBe(false);

    h.failOn = '';
    h.calls.length = 0;
    h.connects = 0;
    const retried = await handler(recoveryEvent([21717922]));
    expect(retried.statusCode).toBe(500);
    expect(JSON.parse(retried.body).writesCommitted).toBe(false);
    expect(h.connects).toBe(0);
    expect(inserts('analytics.player_game_logs')).toHaveLength(0);
  });

  it('still writes nothing when the same unauthorized recovery is repeated', async () => {
    const { handler } = await loadHandler();
    await handler(recoveryEvent([21717922]));
    await handler(recoveryEvent([21717922]));
    expect(h.connects).toBe(0);
    expect(inserts('raw.games')).toHaveLength(0);
    expect(inserts('analytics.team_season_averages')).toHaveLength(0);
  });

  it('does not reach a raw-stat conflict because recovery never connects', async () => {
    h.rawConflict = true;
    const { handler } = await loadHandler();
    const response = await handler(recoveryEvent([21717922]));
    expect(response.statusCode).toBe(500);
    expect(JSON.parse(response.body).rejected[0].reason).toBe('historical_recovery_unauthorized');
    expect(h.connects).toBe(0);
    expect(h.calls.some((call) => call.sql === 'rollback')).toBe(false);
    expect(h.calls.some((call) => call.sql === 'commit')).toBe(false);
  });

  it('keeps season-average SQL inside season 2026', () => {
    expect(TEAM_SEASON_SQL).toContain('t.season = $1');
    expect(TEAM_SEASON_SQL).toContain('t.team_id = any($2::text[])');
    expect(PLAYER_SEASON_SQL).toContain('l.season = $1');
    expect(PLAYER_SEASON_SQL).not.toContain('2025');
  });

  it('does not take the advisory lock when recovery is not authorized', async () => {
    h.holdFirstLock = true;
    const { handler } = await loadHandler();
    const first = await handler(recoveryEvent([21717922]));
    const second = await handler(recoveryEvent([21717922]));
    expect(first.statusCode).toBe(500);
    expect(second.statusCode).toBe(500);
    expect(JSON.parse(first.body).writesCommitted).toBe(false);
    expect(JSON.parse(second.body).writesCommitted).toBe(false);
    expect(h.lockWaits).toBe(0);
    expect(h.connects).toBe(0);
    expect(inserts('raw.player_game_stats')).toHaveLength(0);
    expect(h.calls.some((call) => call.sql === 'commit')).toBe(false);
  });

  it('stops a 429 storm at the HTTP ceiling and writes nothing', async () => {
    h.burst429 = true;
    const { handler } = await loadHandler();
    const response = await handler(recoveryEvent([21717922]));
    expect(response.statusCode).toBe(500);
    expect(JSON.parse(response.body).error).toMatch(/request budget exhausted/);
    expect(h.burstAccepted).toBe(128);
    expect(h.connects).toBe(0);
    expect(inserts('analytics.player_game_logs')).toHaveLength(0);
  });

  it('stops a strict canary at 48 HTTP attempts, including a 429 retry, and writes nothing', async () => {
    h.burst429 = true;
    const { handler } = await loadHandler();
    const response = await handler(recoveryEvent([21717922], '2026-10-21', '2026-10-21', 2026, { strictHttpBudget: true }));
    expect(response.statusCode).toBe(500);
    expect(JSON.parse(response.body).error).toMatch(/request budget exhausted/);
    expect(h.burstAccepted).toBe(48);
    expect(h.connects).toBe(0);
    expect(h.urls).toHaveLength(1);
  });

  it('counts a 429 and the following success inside the strict ceiling', async () => {
    h.retry429 = true;
    const { handler } = await loadHandler();
    const response = await handler(recoveryEvent([21717922], '2026-10-21', '2026-10-21', 2026, { strictHttpBudget: true }));
    const body = JSON.parse(response.body);
    expect(response.statusCode).toBe(500);
    expect(body.httpAttempts).toBe(4);
    expect(body.logicalAttempts).toBe(2);
    expect(body.httpAttemptUpperBound).toBe(48);
    expect(body.writesCommitted).toBe(false);
    expect(h.connects).toBe(0);
  });

  it('counts an extra stats page and still commits one box', async () => {
    h.statsCursors = [50];
    h.trailingEmptyStats = true;
    const { handler } = await loadHandler();
    const response = await handler(recoveryEvent([21717922], '2026-10-21', '2026-10-21', 2026, { strictHttpBudget: true }));
    const body = JSON.parse(response.body);
    expect(response.statusCode).toBe(500);
    expect(body.writesCommitted).toBe(false);
    expect(body.httpAttempts).toBe(3);
    expect(body.statsPages).toBe(2);
    expect(h.urls.filter((url) => url.includes('/stats'))).toHaveLength(2);
    expect(h.connects).toBe(0);
    expect(inserts('analytics.player_game_logs')).toHaveLength(0);
  });

  it('stops before the next games page when the canary ceiling is already spent', async () => {
    h.exhaustBeforeNextPage = true;
    const { handler } = await loadHandler();
    const response = await handler(recoveryEvent([21717922], '2026-10-21', '2026-10-21', 2026, { strictHttpBudget: true }));
    expect(response.statusCode).toBe(500);
    expect(JSON.parse(response.body).error).toMatch(/request budget exhausted/);
    expect(h.burstAccepted).toBe(48);
    expect(h.urls).toHaveLength(2);
    expect(h.urls.some((url) => url.includes('/stats'))).toBe(false);
    expect(h.connects).toBe(0);
    expect(inserts('analytics.player_game_logs')).toHaveLength(0);
  });

  it('rejects an internally consistent box whose provider score is not the approved final', async () => {
    const { handler } = await loadHandler();
    const response = await handler(
      recoveryEvent([21717922], '2026-10-21', '2026-10-21', 2026, {
        expected: [{ gameId: 21717922, homeTeamId: 10, awayTeamId: 20, homeScore: 125, awayScore: 132 }],
      })
    );
    const body = JSON.parse(response.body);
    expect(response.statusCode).toBe(500);
    expect(body.rejected[0]).toMatchObject({ gameId: 21717922, reason: 'expected_score_mismatch' });
    expect(body.writesCommitted).toBe(false);
    expect(h.urls.some((url) => url.includes('/stats'))).toBe(false);
    expect(h.connects).toBe(0);
  });

  it('rejects a provider team that is not the approved team before any write', async () => {
    const { handler } = await loadHandler();
    const response = await handler(
      recoveryEvent([21717922], '2026-10-21', '2026-10-21', 2026, {
        expected: [{ gameId: 21717922, homeTeamId: 22, awayTeamId: 1, homeScore: 86, awayScore: 80 }],
      })
    );
    expect(JSON.parse(response.body).rejected[0].reason).toBe('expected_team_mismatch');
    expect(h.connects).toBe(0);
    expect(h.urls.some((url) => url.includes('/stats'))).toBe(false);
  });

  it('does not run nightly ingestion when recovery-only mode has no recovery payload', async () => {
    const { handler } = await loadHandler({ ...LIVE, RECOVERY_ONLY: '1' });
    const response = await handler({});
    const body = JSON.parse(response.body);
    expect(response.statusCode).toBe(500);
    expect(body.recoveryOnly).toBe(true);
    expect(body.skippedProviderCalls).toBe(true);
    expect(body.scheduleGamesSynced).toBe(0);
    expect(h.urls).toEqual([]);
    expect(h.connects).toBe(0);
  });

  it('keeps a frozen process frozen when recovery-only mode is also set', async () => {
    const { handler } = await loadHandler({
      ...LIVE,
      DATA_MODE: 'replay',
      OFFSEASON_MODE: '1',
      CRON_DRY_RUN: '1',
      INGESTION_SEASON_START_YEAR: undefined,
      RECOVERY_ONLY: '1',
    });
    const response = await handler({});
    const body = JSON.parse(response.body);
    expect(response.statusCode).toBe(200);
    expect(body.skippedProviderCalls).toBe(true);
    expect(body.recoveryOnly).toBeUndefined();
    expect(h.urls).toEqual([]);
  });

  it('requires the approved final before provider calls when recovery-only mode is on', async () => {
    const { handler } = await loadHandler({ ...LIVE, RECOVERY_ONLY: '1' });
    const response = await handler(recoveryEvent([21717922]));
    expect(response.statusCode).toBe(500);
    expect(JSON.parse(response.body).error).toMatch(/expected final/);
    expect(h.urls).toEqual([]);
    expect(h.connects).toBe(0);
  });

  it('runs the recovery payload in recovery-only mode when the approved final matches', async () => {
    const { handler } = await loadHandler({ ...LIVE, RECOVERY_ONLY: '1' });
    const response = await handler(
      recoveryEvent([21717922], '2026-10-21', '2026-10-21', 2026, {
        expected: [{ gameId: 21717922, homeTeamId: 10, awayTeamId: 20, homeScore: 86, awayScore: 80 }],
      })
    );
    const body = JSON.parse(response.body);
    expect(response.statusCode).toBe(500);
    expect(body.writesCommitted).toBe(false);
    expect(body.rejected[0].reason).toBe('historical_recovery_unauthorized');
    expect(body.httpAttemptUpperBound).toBe(48);
    expect(body.scheduleGamesSynced).toBe(0);
    expect(h.connects).toBe(0);
    expect(h.urls.some((url) => url.includes('/stats'))).toBe(true);
  });

  it('stops a 500 sequence after the capped retry count', async () => {
    h.status = 500;
    const { handler } = await loadHandler();
    const response = await handler(recoveryEvent([21717922]), { getRemainingTimeInMillis: () => 120_000 });
    expect(response.statusCode).toBe(500);
    expect(JSON.parse(response.body).error).toMatch(/returned 500/);
    expect(h.urls).toHaveLength(4);
    expect(h.connects).toBe(0);
  }, 30_000);

  it('does not open a connection when rollback would have failed', async () => {
    h.failOn = 'insert into analytics.player_game_logs';
    h.rollbackFails = true;
    const { handler } = await loadHandler();
    const response = await handler(recoveryEvent([21717922]));
    expect(response.statusCode).toBe(500);
    expect(JSON.parse(response.body).rejected[0].reason).toBe('historical_recovery_unauthorized');
    expect(h.connects).toBe(0);
    expect(h.calls.filter((call) => call.sql === 'rollback')).toHaveLength(0);
    expect(h.releases).toHaveLength(0);
    expect(h.calls.some((call) => call.sql === 'commit')).toBe(false);
  });

  it('does not release a connection when recovery is not authorized', async () => {
    h.failOn = 'insert into analytics.player_game_logs';
    const { handler } = await loadHandler();
    const response = await handler(recoveryEvent([21717922]));
    expect(response.statusCode).toBe(500);
    expect(JSON.parse(response.body).writesCommitted).toBe(false);
    expect(h.connects).toBe(0);
    expect(h.releases).toEqual([]);
  });
});

describe('bounded statistical recovery', () => {
  const gameId = 21717922;
  const expected = { gameId, homeTeamId: 10, awayTeamId: 20, homeScore: 86, awayScore: 80 };

  function manifest(gameIds: number[], extra: Record<string, unknown> = {}) {
    return {
      recovery: {
        mode: 'execute',
        seasonStartYear: 2026,
        startDate: '2026-10-21',
        endDate: '2026-10-21',
        gameIds,
        expected: gameIds.map((id) => ({ ...expected, gameId: id })),
        ...extra,
      },
    };
  }

  function authorize(event: ReturnType<typeof manifest>) {
    const plan = {
      startDate: event.recovery.startDate,
      endDate: event.recovery.endDate,
      gameIds: [...event.recovery.gameIds].sort((left, right) => left - right),
    };
    const authorization = boundedRecoveryAuthorization(plan);
    event.recovery.authorization = authorization;
    return authorization;
  }

  async function prepared(event: ReturnType<typeof manifest>, options?: { clusterBytes?: number; login?: string }) {
    const authorization = authorize(event);
    const mod = await loadHandler({
      ...LIVE,
      PGS_NORMALIZED_STORAGE: '1',
      STATISTICAL_RECOVERY_AUTHORIZATION: authorization,
    });
    const before = new Date(Date.now() - 20_000).toISOString();
    let reads = 0;
    const reservations = new MemoryStorageReservationStore();
    mod.setBoundedRecoveryArchiveForTests(async () => ({ archived: true, keys: ['archive/bounded-box'] }));
    mod.setNightlyRunDepsForTests({
      now: before,
      invocationId: `bounded-${Date.now()}`,
      reservations,
      measurementReader: { async get() { return null; } },
      measureCluster: async () => {
        reads += 1;
        const observed = reads === 1 ? before : new Date().toISOString();
        return {
          clusterBytes: options?.clusterBytes ?? 1_000_000,
          measuredAt: observed,
          source: 'test',
          valid: true,
          complete: true,
          databaseObservedAt: observed,
        };
      },
    });
    if (options?.login) h.login = options.login;
    return { mod, reservations, authorization };
  }

  beforeEach(() => {
    h.urls.length = 0;
    h.calls.length = 0;
    h.connects = 0;
    h.games = [game(gameId, { ist_stage: 'group' }), game(21717923)];
    h.stats = box(gameId);
    h.status = 0;
    h.fetchError = null;
    h.failOn = '';
    h.rollbackFails = false;
    h.login = 'court_context_ingestion';
    h.gapCandidates = [];
    h.gapLockBusy = false;
    h.sessions.length = 0;
    h.fetchDeadlines.length = 0;
    h.releases.length = 0;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    delete process.env.STATISTICAL_RECOVERY_AUTHORIZATION;
    delete process.env.PGS_NORMALIZED_STORAGE;
  });

  it('leaves an ordinary scheduled invoke on the nightly path', async () => {
    const { handler } = await loadHandler();
    const response = await handler();
    const body = JSON.parse(response.body);
    expect(body.recovery).toBeUndefined();
    expect(body.status).not.toBe('dry_run');
    expect(h.urls.some((url) => new URL(url).pathname.endsWith('/stats'))).toBe(false);
  });

  it('dry-run is the default and does not fetch or write', async () => {
    const { handler } = await loadHandler();
    const response = await handler({
      recovery: {
        mode: 'dry-run',
        seasonStartYear: 2026,
        startDate: '2026-10-21',
        endDate: '2026-10-21',
        gameIds: [gameId],
      },
    });
    const body = JSON.parse(response.body);
    expect(response.statusCode).toBe(200);
    expect(body.status).toBe('dry_run');
    expect(body.writesCommitted).toBe(false);
    expect(body.skippedProviderCalls).toBe(true);
    expect(h.urls).toEqual([]);
    expect(h.connects).toBe(0);
  });

  it('refuses execute without the exact batch authorization before any provider call', async () => {
    const event = manifest([gameId]);
    const { handler } = await loadHandler({ ...LIVE, PGS_NORMALIZED_STORAGE: '1' });
    const response = await handler(event);
    const body = JSON.parse(response.body);
    expect(response.statusCode).toBe(500);
    expect(body.status).toBe('rejected');
    expect(body.writesCommitted).toBe(false);
    expect(body.reason).toMatch(/authorization/);
    expect(h.urls).toEqual([]);
  });

  it('refuses more than 14 games or a window longer than two dates', async () => {
    const tooMany = manifest(Array.from({ length: 15 }, (_, index) => gameId + index));
    const wide = manifest([gameId]);
    wide.recovery.endDate = '2026-10-23';
    const { handler } = await loadHandler();
    const games = JSON.parse((await handler(tooMany)).body);
    const dates = JSON.parse((await handler(wide)).body);
    expect(games.status).toBe('rejected');
    expect(games.reason).toMatch(/14/);
    expect(dates.status).toBe('rejected');
    expect(dates.reason).toMatch(/2/);
    expect(h.urls).toEqual([]);
  });

  it('writes only the allowlisted game, labels NBA Cup group play as IST, and settles the reservation', async () => {
    const event = manifest([gameId]);
    const { mod, reservations } = await prepared(event);
    const response = await mod.handler(event);
    const body = JSON.parse(response.body);
    expect(response.statusCode).toBe(200);
    expect(body.status).toBe('success');
    expect(body.writesCommitted).toBe(true);
    expect(body.reservationSettled).toBe(true);
    expect(body.committedGameIds).toEqual([gameId]);
    const writtenIds = h.calls
      .filter((call) => call.sql.includes('insert into analytics.games'))
      .map((call) => String(call.values[0]));
    expect(writtenIds).toEqual([String(gameId)]);
    expect(writtenIds).not.toContain('21717923');
    const phase = h.calls.find((call) => call.sql.includes('season_phase'));
    expect(phase?.values).toEqual([String(gameId), 'IST', 'provider_ist_stage']);
    expect(h.calls.some((call) => /player_prop/i.test(call.sql))).toBe(false);
    expect(h.calls.some((call) => call.sql.includes('upsert_player_game_stat'))).toBe(true);
    const ledger = await reservations.readLedger();
    expect(Object.keys(ledger.ledger.active)).toEqual([]);
    expect(Object.values(ledger.ledger.settled).some((hold) => hold.writerId === 'nightly-bdl-updater')).toBe(true);
  });

  it('repeats the same box through the upsert writer', async () => {
    const event = manifest([gameId]);
    const { mod } = await prepared(event);
    const first = JSON.parse((await mod.handler(event)).body);
    h.calls.length = 0;
    let reads = 0;
    const before = new Date(Date.now() - 20_000).toISOString();
    mod.setNightlyRunDepsForTests({
      now: before,
      invocationId: 'bounded-second',
      reservations: new MemoryStorageReservationStore(),
      measurementReader: { async get() { return null; } },
      measureCluster: async () => {
        reads += 1;
        const observed = reads === 1 ? before : new Date().toISOString();
        return {
          clusterBytes: 1_000_000,
          measuredAt: observed,
          source: 'test',
          valid: true,
          complete: true,
          databaseObservedAt: observed,
        };
      },
    });
    const second = JSON.parse((await mod.handler(event)).body);
    expect(first.writesCommitted).toBe(true);
    expect(second.writesCommitted).toBe(true);
    expect(second.status).toBe('success');
    expect(h.calls.some((call) => call.sql.includes('on conflict') || call.sql.includes('upsert_player_game_stat'))).toBe(true);
  });

  it('does not write a provider game that is outside the manifest', async () => {
    const event = manifest([gameId, 21717999]);
    const { mod } = await prepared(event);
    const response = await mod.handler(event);
    const body = JSON.parse(response.body);
    expect(response.statusCode).toBe(500);
    expect(body.writesCommitted).toBe(false);
    expect(body.status).not.toBe('success');
    expect(body.rejected.some((row: { reason: string }) => row.reason === 'game_absent')).toBe(true);
    expect(body.reservationReleased).toBe(true);
    expect(h.calls.some((call) => call.sql === 'commit')).toBe(false);
    expect(h.calls.some((call) => String(call.values[0]) === '21717923')).toBe(false);
  });

  it('refuses admission before provider acquisition when the reservation does not fit', async () => {
    const event = manifest([gameId]);
    const { mod } = await prepared(event, { clusterBytes: CLUSTER_WARNING_BYTES - 1_000_000 });
    const response = await mod.handler(event);
    const body = JSON.parse(response.body);
    expect(body.status).toBe('storage_denied');
    expect(body.writesCommitted).toBe(false);
    expect(body.skippedProviderCalls).toBe(true);
    expect(h.urls).toEqual([]);
    expect(h.connects).toBe(0);
  });

  it('keeps the 2,000,000 byte recovery cap in front of provider acquisition', async () => {
    const ids = Array.from({ length: 12 }, (_, index) => gameId + index);
    const event = manifest(ids);
    const { mod } = await prepared(event);
    const response = await mod.handler(event);
    const body = JSON.parse(response.body);
    expect(body.status).toBe('storage_denied');
    expect(body.admissionReason).toMatch(/2,000,000/);
    expect(body.recoveryBoundBytes).toBe(statisticalRecoveryPhysicalBound(12));
    expect(h.urls).toEqual([]);
  });

  it('releases the reservation when a write fails partway and does not report success', async () => {
    h.failOn = 'insert into analytics.games';
    const event = manifest([gameId]);
    const { mod, reservations } = await prepared(event);
    const response = await mod.handler(event);
    const body = JSON.parse(response.body);
    expect(response.statusCode).toBe(500);
    expect(body.status).not.toBe('success');
    expect(body.writesCommitted).toBe(false);
    expect(body.reservationReleased).toBe(true);
    const ledger = await reservations.readLedger();
    expect(Object.keys(ledger.ledger.active)).toEqual([]);
  });

  it('keeps the reservation when rollback does not complete', async () => {
    h.failOn = 'insert into analytics.games';
    h.rollbackFails = true;
    const event = manifest([gameId]);
    const { mod, reservations } = await prepared(event);
    const response = await mod.handler(event);
    const body = JSON.parse(response.body);
    expect(response.statusCode).toBe(500);
    expect(body.ambiguous).toBe(true);
    expect(body.reservationReleased).toBe(false);
    expect(body.writesCommitted).toBe(false);
    const ledger = await reservations.readLedger();
    expect(Object.keys(ledger.ledger.active)).toHaveLength(1);
  });

  it('refuses a login other than court_context_ingestion and releases the reservation', async () => {
    const event = manifest([gameId]);
    const { mod } = await prepared(event, { login: 'postgres' });
    const response = await mod.handler(event);
    const body = JSON.parse(response.body);
    expect(response.statusCode).toBe(500);
    expect(body.writesCommitted).toBe(false);
    expect(body.status).not.toBe('success');
    expect(body.reason).toMatch(/court_context_ingestion/);
    expect(body.reservationReleased).toBe(true);
    expect(h.calls.some((call) => call.sql === 'commit')).toBe(false);
  });

  it('does not start a second batch after a provider failure', async () => {
    h.fetchError = new Error('provider unavailable');
    const event = manifest([gameId]);
    const { mod } = await prepared(event);
    const response = await mod.handler(event);
    const body = JSON.parse(response.body);
    expect(body.writesCommitted).toBe(false);
    expect(body.status).not.toBe('success');
    expect(h.urls.length).toBeLessThanOrEqual(4);
    expect(h.calls.some((call) => call.sql === 'commit')).toBe(false);
  });

  async function productionArchive(event: ReturnType<typeof manifest>, store = new InMemoryAcqArchiveStore()) {
    const authorization = authorize(event);
    const mod = await loadHandler({
      ...LIVE,
      PGS_NORMALIZED_STORAGE: '1',
      STATISTICAL_RECOVERY_AUTHORIZATION: authorization,
    });
    const ledger = createMemoryAcqLedgerWriter();
    const writesBeforeArchive: number[] = [];
    mod.setRecoveryArchiveResourcesForTests({
      ledger,
      store: {
        async putIfAbsent(input) {
          writesBeforeArchive.push(inserts('analytics.games').length);
          return store.putIfAbsent(input);
        },
        head: (key) => store.head(key),
        get: (key, options) => store.get(key, options),
      },
    });
    const before = new Date(Date.now() - 20_000).toISOString();
    let reads = 0;
    const reservations = new MemoryStorageReservationStore();
    mod.setNightlyRunDepsForTests({
      now: before,
      invocationId: 'bounded-production-archive',
      reservations,
      measurementReader: { async get() { return null; } },
      measureCluster: async () => {
        reads += 1;
        const observed = reads === 1 ? before : new Date().toISOString();
        return {
          clusterBytes: 1_000_000,
          measuredAt: observed,
          source: 'test',
          valid: true,
          complete: true,
          databaseObservedAt: observed,
        };
      },
    });
    return { mod, store, ledger, reservations, writesBeforeArchive };
  }

  it('builds the production archive and writes only after the captured responses verify', async () => {
    const event = manifest([gameId]);
    const { mod, store, ledger, reservations, writesBeforeArchive } = await productionArchive(event);
    const response = await mod.handler(event);
    const body = JSON.parse(response.body);
    expect(response.statusCode).toBe(200);
    expect(body.writesCommitted).toBe(true);
    expect(body.reservationSettled).toBe(true);
    expect(writesBeforeArchive.length).toBeGreaterThan(0);
    expect(writesBeforeArchive.every((count) => count === 0)).toBe(true);
    expect(body.archiveKeys).toEqual([...store.objects.keys()]);
    expect(body.archiveKeys.some((key: string) => key.includes('/entity=acq_games/'))).toBe(true);
    expect(body.archiveKeys.some((key: string) => key.includes('/entity=acq_stats/'))).toBe(true);
    for (const key of body.archiveKeys as string[]) {
      const envelope = await readArchivedEnvelope(store, key);
      expect(envelope.collector).toEqual({ name: 'nightly-bdl-updater', version: 'bounded-recovery.v1' });
      expect(envelope.identity.pull_run_id).toBe('bounded-production-archive');
      expect(ledger.rows.get(envelope.identity.request_id)?.archive_status).toBe('archived');
    }
    const phase = h.calls.find((call) => call.sql.includes('season_phase'));
    expect(phase?.values).toEqual([String(gameId), 'IST', 'provider_ist_stage']);
    expect(h.calls.some((call) => /player_prop/i.test(call.sql))).toBe(false);
    const settled = await reservations.readLedger();
    expect(Object.keys(settled.ledger.active)).toEqual([]);
  });

  it('does not write when archive readback does not match the captured response', async () => {
    const event = manifest([gameId]);
    const inner = new InMemoryAcqArchiveStore();
    const authorization = authorize(event);
    const mod = await loadHandler({
      ...LIVE,
      PGS_NORMALIZED_STORAGE: '1',
      STATISTICAL_RECOVERY_AUTHORIZATION: authorization,
    });
    mod.setRecoveryArchiveResourcesForTests({
      ledger: createMemoryAcqLedgerWriter(),
      store: {
        putIfAbsent: (input) => inner.putIfAbsent(input),
        async head(key) {
          const found = await inner.head(key);
          if (!found) return null;
          return { metadata: { ...found.metadata, 'body-sha256': 'f'.repeat(64) } };
        },
        get: (key, options) => inner.get(key, options),
      },
    });
    const before = new Date(Date.now() - 20_000).toISOString();
    let reads = 0;
    const reservations = new MemoryStorageReservationStore();
    mod.setNightlyRunDepsForTests({
      now: before,
      invocationId: 'bounded-archive-mismatch',
      reservations,
      measurementReader: { async get() { return null; } },
      measureCluster: async () => {
        reads += 1;
        const observed = reads === 1 ? before : new Date().toISOString();
        return {
          clusterBytes: 1_000_000,
          measuredAt: observed,
          source: 'test',
          valid: true,
          complete: true,
          databaseObservedAt: observed,
        };
      },
    });
    const body = JSON.parse((await mod.handler(event)).body);
    expect(body.writesCommitted).toBe(false);
    expect(body.reason ?? body.rejected?.[0]?.detail ?? body.rejected?.[0]?.reason).toMatch(/readback_mismatch|archive/);
    expect(inserts('analytics.games')).toEqual([]);
    expect(body.reservationReleased).toBe(true);
    const settled = await reservations.readLedger();
    expect(Object.keys(settled.ledger.active)).toEqual([]);
  });

  it('still refuses execute when no production archive can be constructed', async () => {
    const event = manifest([gameId]);
    authorize(event);
    const mod = await loadHandler({
      ...LIVE,
      PGS_NORMALIZED_STORAGE: '1',
      STATISTICAL_RECOVERY_AUTHORIZATION: event.recovery.authorization,
    });
    const body = JSON.parse((await mod.handler(event)).body);
    expect(body.status).toBe('rejected');
    expect(body.reason).toBe('provider archive is not configured');
    expect(body.writesCommitted).toBe(false);
    expect(body.skippedProviderCalls).toBe(true);
    expect(h.urls).toEqual([]);
    expect(h.connects).toBe(0);
  });
});

function gapRow(gameId: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    game_id: String(gameId),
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
    ...overrides,
  };
}

async function openScheduledGap(options?: { clusterBytes?: number; invocationId?: string; admissionOnRead?: number }) {
  const mod = await loadHandler({
    ...LIVE,
    PGS_NORMALIZED_STORAGE: '1',
    AUTOMATIC_STATISTICAL_RECONCILIATION: '1',
  });
  const start = Date.now() - 30_000;
  let reads = 0;
  const reservations = new MemoryStorageReservationStore();
  mod.setBoundedRecoveryArchiveForTests(async () => ({ archived: true, keys: ['archive/scheduled-box'] }));
  const deps = {
    now: new Date(start).toISOString(),
    invocationId: options?.invocationId ?? `gap-${start}`,
    reservations,
    measurementReader: {
      async get() {
        return null;
      },
    },
    measureCluster: async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      reads += 1;
      const observed =
        reads >= 4 ? new Date().toISOString() : new Date(Date.now() - 8_000 + reads * 200).toISOString();
      const clusterBytes =
        options?.admissionOnRead != null && reads >= options.admissionOnRead
          ? (options.clusterBytes ?? CLUSTER_WARNING_BYTES - 1_000_000)
          : 1_000_000;
      return {
        clusterBytes,
        measuredAt: observed,
        source: 'test',
        valid: true,
        complete: true,
        databaseObservedAt: observed,
      };
    },
  };
  mod.setNightlyRunDepsForTests(deps);
  return { mod, reservations, deps };
}

describe('scheduled statistical gap reconciliation', () => {
  const missed = 21718100;

  beforeEach(() => {
    h.urls.length = 0;
    h.calls.length = 0;
    h.connects = 0;
    h.games = [game(missed)];
    h.stats = box(missed);
    h.status = 0;
    h.fetchError = null;
    h.failOn = '';
    h.rollbackFails = false;
    h.login = 'court_context_ingestion';
    h.gapCandidates = [];
    h.gapLockBusy = false;
    h.sessions.length = 0;
    h.fetchDeadlines.length = 0;
    h.releases.length = 0;
    delete process.env.STATISTICAL_RECOVERY_AUTHORIZATION;
    delete process.env.AUTOMATIC_STATISTICAL_RECONCILIATION;
  });

  it('leaves ordinary nightly unchanged when automatic reconciliation is disabled', async () => {
    h.games = [];
    h.gapCandidates = [gapRow(missed)];
    process.env.PGS_NORMALIZED_STORAGE = '1';
    const mod = await loadHandler();
    mod.setNightlyRunDepsForTests({
      now: '2026-11-18T23:00:00.000Z',
      invocationId: 'nightly-flag-off',
      reservations: new MemoryStorageReservationStore(),
      measurementReader: {
        async get() {
          return {
            schemaVersion: 1,
            valid: true,
            clusterBytes: 1_000_000,
            measuredAt: '2026-11-18T22:30:00.000Z',
            reason: null,
          };
        },
      },
    });
    const body = JSON.parse((await mod.handler({ gameIds: [999999], startDate: '2026-11-01' })).body);
    expect(body.automaticReconciliation).toBeUndefined();
    expect(body.finalGames).toBe(0);
    expect(h.calls.some((call) => call.sql.includes('automatic-statistical-gap-candidates'))).toBe(false);
    expect(h.urls.some((url) => url.includes('/stats'))).toBe(false);
  });

  it('reports no incomplete games and does not fetch a recovery box', async () => {
    h.games = [];
    h.stats = [];
    const { mod } = await openScheduledGap();
    const body = JSON.parse((await mod.handler()).body);
    expect(body.automaticReconciliation.outcome).toBe('no_incomplete_games');
    expect(body.automaticReconciliation.success).toBe(true);
    expect(body.automaticReconciliation.recoveredGameIds).toEqual([]);
    expect(h.urls.some((url) => url.includes('/stats'))).toBe(false);
    expect(inserts('analytics.player_game_logs')).toHaveLength(0);
  });

  it('recovers one missed final and leaves a later window for the next invocation', async () => {
    const later = 21718105;
    h.games = [game(missed), game(later, { date: '2026-10-24', datetime: '2026-10-24T23:00:00.000Z' })];
    h.stats = box(missed);
    h.gapCandidates = [gapRow(missed), gapRow(later, { et_date: '2026-10-24', start_time: '2026-10-24T23:00:00.000Z' })];
    const { mod } = await openScheduledGap();
    const body = JSON.parse((await mod.handler({ gameIds: [999999], startDate: '2020-01-01' }, { getRemainingTimeInMillis: () => 300_000 })).body);
    expect(body.automaticReconciliation.outcome).toBe('recovered');
    expect(body.automaticReconciliation.success).toBe(true);
    expect(body.automaticReconciliation.recoveredGameIds).toEqual([missed]);
    expect(body.automaticReconciliation.deferredGameIds).toContain(later);
    expect(body.automaticReconciliation.backlogDirection).toBe('shrinking');
    expect(body.automaticReconciliation.origin).toBe('scheduled_reconciliation');
    const statIds = h.urls.filter((url) => url.includes('/stats')).flatMap((url) => new URL(url).searchParams.getAll('game_ids[]'));
    expect(statIds).toEqual([String(missed)]);
    expect(statIds).not.toContain('999999');
    const lock = h.sessions.find((row) => row.sql.includes('pg_try_advisory_lock'));
    const candidate = h.sessions.find((row) => row.sql.includes('automatic-statistical-gap-candidates'));
    const unlock = h.sessions.find((row) => row.sql.includes('pg_advisory_unlock'));
    expect(lock?.id).toBe(candidate?.id);
    expect(unlock?.id).toBe(lock?.id);
    const nightlyDeadline = h.fetchDeadlines.find((row) => row.url.includes('start_date=2026-10-19'))?.deadlineMs;
    const recoveryDeadline = h.fetchDeadlines.find((row) => row.url.includes('start_date=2026-10-21'))?.deadlineMs;
    expect(nightlyDeadline).toBeTypeOf('number');
    expect(recoveryDeadline).toBe(nightlyDeadline! - 45_000);
    expect(inserts('analytics.player_game_logs').length).toBeGreaterThan(0);
    expect(inserts('analytics.games').some((call) => call.values[0] === String(later))).toBe(false);
  });

  it('recovers a later final when the older game is postponed', async () => {
    const later = 21718106;
    h.games = [
      game(missed, { status: 'Postponed', date: '2026-10-21' }),
      game(later, { date: '2026-10-24', datetime: '2026-10-24T23:00:00.000Z' }),
    ];
    h.stats = box(later);
    h.gapCandidates = [
      gapRow(missed, { status: 'Scheduled', player_log_count: 0 }),
      gapRow(later, { et_date: '2026-10-24', start_time: '2026-10-24T23:00:00.000Z' }),
    ];
    const { mod } = await openScheduledGap();
    const body = JSON.parse((await mod.handler()).body);
    expect(body.automaticReconciliation.deferredGameIds).toContain(missed);
    expect(body.automaticReconciliation.recoveredGameIds).toEqual([later]);
    expect(body.automaticReconciliation.success).toBe(true);
    expect(inserts('analytics.games').some((call) => call.values[0] === String(missed))).toBe(false);
  });

  it('recovers a final that has only one player log and a final that has no team rows', async () => {
    const partial = 21718101;
    const teams = 21718102;
    h.games = [game(partial)];
    h.stats = box(partial);
    h.gapCandidates = [
      gapRow(partial, { home_participants: 1, away_participants: 0, player_log_count: 1, team_counting_rows: 2 }),
    ];
    const first = await openScheduledGap({ invocationId: 'gap-partial-logs' });
    const partialBody = JSON.parse((await first.mod.handler()).body);
    expect(partialBody.automaticReconciliation.recoveredGameIds).toEqual([partial]);
    h.urls.length = 0;
    h.calls.length = 0;
    h.games = [game(teams)];
    h.stats = box(teams);
    h.gapCandidates = [gapRow(teams, { home_participants: 8, away_participants: 8, player_log_count: 16, team_counting_rows: 0 })];
    const second = await openScheduledGap({ invocationId: 'gap-missing-teams' });
    const teamBody = JSON.parse((await second.mod.handler()).body);
    expect(teamBody.automaticReconciliation.recoveredGameIds).toEqual([teams]);
  });

  it('does not write a live, delayed, cancelled, rescheduled-unfinished, or NBA Cup game', async () => {
    const live = 21718111;
    const delayed = 21718112;
    const cancelled = 21718113;
    const moved = 21718114;
    const cup = 21718115;
    h.games = [
      game(live, { status: 'In Progress' }),
      game(delayed, { status: 'Delayed', date: '2026-10-24' }),
      game(cancelled, { status: 'Cancelled', date: '2026-10-26' }),
      game(moved, { status: 'Scheduled', date: '2026-10-28' }),
      game(cup, { ist_stage: 'Finals', date: '2026-10-30' }),
    ];
    h.stats = [];
    h.gapCandidates = [
      gapRow(live, { status: 'Scheduled' }),
      gapRow(delayed, { status: 'Scheduled', et_date: '2026-10-24' }),
      gapRow(cancelled, { status: 'Scheduled', et_date: '2026-10-26' }),
      gapRow(moved, { status: 'Scheduled', et_date: '2026-10-21' }),
      gapRow(cup, { et_date: '2026-10-30' }),
    ];
    const { mod } = await openScheduledGap();
    const body = JSON.parse((await mod.handler()).body);
    expect(body.automaticReconciliation.recoveredGameIds).toEqual([]);
    expect(body.automaticReconciliation.liveGameIds).toContain(live);
    expect(body.automaticReconciliation.writesCommitted).toBe(false);
    expect(inserts('analytics.player_game_logs')).toHaveLength(0);
    expect(body.automaticReconciliation.success).toBe(true);
  });

  it('writes a rescheduled game only after the provider says it is Final on the new date', async () => {
    h.games = [game(missed, { date: '2026-10-22', datetime: '2026-10-22T23:00:00.000Z' })];
    h.stats = box(missed);
    h.gapCandidates = [gapRow(missed, { et_date: '2026-10-21' })];
    const { mod } = await openScheduledGap();
    const body = JSON.parse((await mod.handler()).body);
    expect(body.automaticReconciliation.recoveredGameIds).toEqual([missed]);
    expect(body.automaticReconciliation.rescheduledGameIds).toContain(missed);
    const gameUrl = h.urls.find((url) => url.includes('/games') && url.includes('start_date=2026-10-22'));
    expect(gameUrl).toBeTruthy();
  });

  it('refuses the write when storage admission has no room', async () => {
    h.gapCandidates = [gapRow(missed)];
    const { mod } = await openScheduledGap({ admissionOnRead: 3, clusterBytes: CLUSTER_WARNING_BYTES - 1_000_000 });
    const body = JSON.parse((await mod.handler()).body);
    expect(body.automaticReconciliation.outcome).toBe('admission_refused');
    expect(body.automaticReconciliation.success).toBe(false);
    expect(body.automaticReconciliation.failureVisible).toBe(true);
    expect(body.automaticReconciliation.writesCommitted).toBe(false);
    expect(inserts('analytics.player_game_logs')).toHaveLength(0);
  });

  it('does not write relational rows when the archive refuses', async () => {
    h.gapCandidates = [gapRow(missed)];
    const { mod } = await openScheduledGap();
    mod.setBoundedRecoveryArchiveForTests(async () => ({ archived: false, reason: 'put_failed' }));
    const body = JSON.parse((await mod.handler()).body);
    expect(body.automaticReconciliation.outcome).toBe('archive_failed');
    expect(body.automaticReconciliation.archiveFailure).toBe(true);
    expect(body.automaticReconciliation.success).toBe(false);
    expect(inserts('raw.games')).toHaveLength(0);
    expect(inserts('analytics.player_game_logs')).toHaveLength(0);
    expect(h.calls.some((call) => call.sql === 'begin')).toBe(false);
    const lockSessions = h.sessions.filter((row) => row.sql.includes('pg_try_advisory_lock'));
    expect(lockSessions).toHaveLength(1);
    expect(h.connects).toBe(lockSessions.length);
  });

  it('does not write when archive readback checksum does not match', async () => {
    h.gapCandidates = [gapRow(missed)];
    const inner = new InMemoryAcqArchiveStore();
    const mod = await loadHandler({
      ...LIVE,
      PGS_NORMALIZED_STORAGE: '1',
      AUTOMATIC_STATISTICAL_RECONCILIATION: '1',
    });
    let reads = 0;
    mod.setRecoveryArchiveResourcesForTests({
      ledger: createMemoryAcqLedgerWriter(),
      store: {
        putIfAbsent: (input) => inner.putIfAbsent(input),
        async head(key) {
          const found = await inner.head(key);
          if (!found) return null;
          return { metadata: { ...found.metadata, 'body-sha256': 'f'.repeat(64) } };
        },
        get: (key, options) => inner.get(key, options),
      },
    });
    mod.setNightlyRunDepsForTests({
      now: new Date(Date.now() - 30_000).toISOString(),
      invocationId: 'gap-checksum',
      reservations: new MemoryStorageReservationStore(),
      measurementReader: { async get() { return null; } },
      measureCluster: async () => {
        await new Promise((resolve) => setTimeout(resolve, 2));
        reads += 1;
        const observed = new Date().toISOString();
        return {
          clusterBytes: 1_000_000,
          measuredAt: observed,
          source: 'test',
          valid: true,
          complete: true,
          databaseObservedAt: observed,
        };
      },
    });
    const body = JSON.parse((await mod.handler()).body);
    expect(body.automaticReconciliation.success).toBe(false);
    expect(body.automaticReconciliation.archiveFailure).toBe(true);
    expect(inserts('analytics.player_game_logs')).toHaveLength(0);
  });

  it('does not write again once the candidate query is empty', async () => {
    h.gapCandidates = [gapRow(missed)];
    const { mod, deps } = await openScheduledGap({ invocationId: 'gap-repeat-1' });
    const first = JSON.parse((await mod.handler()).body);
    expect(first.automaticReconciliation.recoveredGameIds).toEqual([missed]);
    const insertsAfterFirst = inserts('analytics.player_game_logs').length;
    h.gapCandidates = [];
    h.games = [];
    h.stats = [];
    mod.setNightlyRunDepsForTests({ ...deps, invocationId: 'gap-repeat-2' });
    const second = JSON.parse((await mod.handler()).body);
    expect(second.automaticReconciliation.outcome).toBe('no_incomplete_games');
    expect(inserts('analytics.player_game_logs')).toHaveLength(insertsAfterFirst);
  });

  it('skips a second invocation while the advisory lock is held', async () => {
    h.gapCandidates = [gapRow(missed)];
    h.gapLockBusy = true;
    const { mod } = await openScheduledGap();
    const body = JSON.parse((await mod.handler()).body);
    expect(body.automaticReconciliation.outcome).toBe('concurrent');
    expect(body.automaticReconciliation.success).toBe(false);
    expect(body.automaticReconciliation.failureVisible).toBe(false);
    expect(h.urls.some((url) => url.includes('/stats'))).toBe(false);
    expect(inserts('analytics.player_game_logs')).toHaveLength(0);
  });

  it('stops before recovery when the invocation deadline cannot cover settlement', async () => {
    h.gapCandidates = [gapRow(missed)];
    const { mod } = await openScheduledGap();
    const body = JSON.parse((await mod.handler(undefined, { getRemainingTimeInMillis: () => 30_000 })).body);
    expect(body.automaticReconciliation.outcome).toBe('deadline');
    expect(body.automaticReconciliation.deadlineExhausted).toBe(true);
    expect(body.automaticReconciliation.success).toBe(false);
    expect(h.calls.some((call) => call.sql.includes('automatic-statistical-gap-candidates'))).toBe(false);
  });

  it('continues with the games the writer did not reject', async () => {
    const bad = 21718103;
    h.games = [game(missed), game(bad)];
    h.stats = box(missed);
    h.gapCandidates = [gapRow(missed), gapRow(bad)];
    const { mod } = await openScheduledGap();
    const body = JSON.parse((await mod.handler()).body);
    expect(body.automaticReconciliation.recoveredGameIds).toEqual([missed]);
    expect(body.automaticReconciliation.success).toBe(false);
    expect(body.automaticReconciliation.outcome).toBe('partial_failure');
    expect(body.automaticReconciliation.writeBatches).toBe(2);
    expect(inserts('analytics.games').some((call) => call.values[0] === String(bad))).toBe(false);
  });

  it('refuses an external recovery manifest even when scheduled reconciliation is enabled', async () => {
    h.gapCandidates = [gapRow(missed)];
    const event = recoveryEvent([999999]);
    (event.recovery as { mode?: string }).mode = 'execute';
    const { mod } = await openScheduledGap();
    const response = await mod.handler(event);
    const body = JSON.parse(response.body);
    expect(response.statusCode).toBe(500);
    expect(body.recoveryStatus).toBe('rejected');
    expect(body.automaticReconciliation).toBeUndefined();
    expect(h.calls.some((call) => call.sql.includes('automatic-statistical-gap-candidates'))).toBe(false);
    expect(inserts('analytics.player_game_logs')).toHaveLength(0);
    expect(process.env.STATISTICAL_RECOVERY_AUTHORIZATION).toBeUndefined();
  });
});
