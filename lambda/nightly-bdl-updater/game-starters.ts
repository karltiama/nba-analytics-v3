/**
 * Nightly starters: finished games → analytics.game_starters, from BDL /nba/v1/lineups (GOAT).
 *
 * Same certification as the one-off 2026 backfill and the postgame starters stage
 * (evaluateStartersStage): exactly 5+5 starters, top-level team.id only, canonical identity gate.
 * Post-tip confirmed, never pregame.
 *
 * Each run picks Final games of the live season from the last CATCH_UP_DAYS ET days that have no
 * starters yet, so tonight's games and any game a bad night missed are both covered. Each game is
 * written in its own transaction (targeted delete + upsert). Non-fatal: a failure is logged and
 * never fails the nightly run.
 *
 * After the games are written it compares the newest starters date with the newest box-score date
 * and logs `game_starters_behind` when starters trail by STARTERS_BEHIND_ALERT_DAYS or more. The
 * CloudWatch alarm on that line emails the ingestion alert topic.
 */
import type { PoolClient } from 'pg';
import { evaluateStartersStage } from '@/lib/postgame/starters-stage';
import { extractStarterCandidatesFromArchive } from '@/lib/archive/game-starters-from-lineups';
import { loadPartialIdentityIndex, type SqlQuery } from '@/lib/identity/player-identity-store';
import { GAME_STARTERS_DELETE_FOR_GAME_SQL, GAME_STARTERS_UPSERT_SQL } from '@/lib/postgame/writes';

export const GAME_STARTERS_SOURCE = 'bdl_lineups_nightly';
/** ET days back from today that a run looks for Final games without starters. */
export const CATCH_UP_DAYS = 7;
/** At most this many games per run. A normal night has 15 or fewer; the rest wait for tomorrow. */
export const MAX_GAMES_PER_RUN = 40;
/** Alert when the newest starters date trails the newest box score by this many days or more. */
export const STARTERS_BEHIND_ALERT_DAYS = 2;

export const GAMES_MISSING_STARTERS_SQL = `
  select g.game_id, g.season::text as season, g.home_team_id, g.away_team_id
    from analytics.games g
   where g.season::text = $1
     and g.status = 'Final'
     and (g.start_time at time zone 'America/New_York')::date >= ((now() at time zone 'America/New_York')::date - $2::int)
     and not exists (select 1 from analytics.game_starters s where s.game_id = g.game_id)
   order by g.start_time, g.game_id
   limit $3`;

/** Newest box-score date and newest starters date for the season, both ET. */
export const STARTERS_FRESHNESS_SQL = `
  select
    (select max(l.game_date)::text from analytics.player_game_logs l where l.season::text = $1) as box_date,
    (select max((g.start_time at time zone 'America/New_York')::date)::text
       from analytics.game_starters s join analytics.games g on g.game_id = s.game_id
      where s.season = $1) as starters_date`;

type GameRow = { game_id: string; season: string; home_team_id: string; away_team_id: string };

export type LineupsFetch = (gameId: string) => Promise<{ httpStatus: number | null; payload: unknown }>;

export type GameStartersResult = {
  candidates: number;
  written: number;
  notReady: number;
  failed: number;
  /** Days the newest starters trail the newest box score. Null when either is unknown. */
  behindDays: number | null;
};

export type GameStartersDeps = {
  query: SqlQuery;
  connect: () => Promise<PoolClient>;
  fetchLineups: LineupsFetch;
  /** Stop before another provider call once this returns true. */
  outOfTime?: () => boolean;
  log?: (line: Record<string, unknown>) => void;
  now?: () => Date;
};

export function daysBetween(fromYmd: string, toYmd: string): number {
  const a = Date.parse(`${fromYmd}T00:00:00Z`);
  const b = Date.parse(`${toYmd}T00:00:00Z`);
  return Math.round((b - a) / 86_400_000);
}

export async function syncGameStarters(season: string, deps: GameStartersDeps): Promise<GameStartersResult> {
  const log = deps.log ?? ((line) => console.log(JSON.stringify(line)));
  const result: GameStartersResult = { candidates: 0, written: 0, notReady: 0, failed: 0, behindDays: null };

  let games: GameRow[];
  try {
    games = (await deps.query<GameRow>(GAMES_MISSING_STARTERS_SQL, [season, CATCH_UP_DAYS, MAX_GAMES_PER_RUN])).rows;
  } catch (err) {
    log({ evt: 'game_starters_failed', stage: 'select', error: String(err) });
    return result;
  }
  result.candidates = games.length;

  const fetched: { game: GameRow; httpStatus: number | null; payload: unknown }[] = [];
  for (const game of games) {
    if (deps.outOfTime?.()) {
      log({ evt: 'game_starters_deadline', remaining_games: games.length - fetched.length });
      break;
    }
    try {
      const r = await deps.fetchLineups(game.game_id);
      fetched.push({ game, httpStatus: r.httpStatus, payload: r.payload });
    } catch (err) {
      result.failed++;
      log({ evt: 'game_starters_failed', stage: 'fetch', game_id: game.game_id, error: String(err) });
    }
  }

  if (fetched.length > 0) {
    const providerIds = fetched.flatMap((f) =>
      extractStarterCandidatesFromArchive(f.game.game_id, f.payload, f.game.season).starterCandidates.map((r) => r.playerId)
    );
    let identityIndex: Awaited<ReturnType<typeof loadPartialIdentityIndex>>;
    try {
      identityIndex = await loadPartialIdentityIndex(deps.query, 'balldontlie', providerIds);
    } catch (err) {
      result.failed += fetched.length;
      log({ evt: 'game_starters_failed', stage: 'identity', error: String(err) });
      return finishWithFreshness(season, deps, result, log);
    }
    const observedAt = (deps.now?.() ?? new Date()).toISOString();

    for (const f of fetched) {
      const stage = evaluateStartersStage({
        game: { gameId: f.game.game_id, season: f.game.season, homeTeamId: f.game.home_team_id, awayTeamId: f.game.away_team_id },
        payload: f.payload,
        httpStatus: f.httpStatus,
        identityIndex,
        observedAt,
        attempt: 1,
        maxAttempts: 1,
      });
      if (stage.status !== 'READY') {
        result.notReady++;
        log({
          evt: 'game_starters_not_ready',
          game_id: f.game.game_id,
          status: stage.status,
          reason: stage.reasonCode,
          http: stage.httpStatus,
          starters: stage.inputCount,
        });
        continue;
      }
      const writes = stage.writes.map((w) => ({ ...w, season: f.game.season, source: GAME_STARTERS_SOURCE }));
      let client: PoolClient | null = null;
      try {
        client = await deps.connect();
        await client.query('begin');
        await client.query(GAME_STARTERS_DELETE_FOR_GAME_SQL, [f.game.game_id, f.game.season]);
        await client.query(GAME_STARTERS_UPSERT_SQL, [
          writes.map((w) => w.gameId),
          writes.map((w) => w.teamId),
          writes.map((w) => w.playerId),
          writes.map((w) => w.position),
          writes.map((w) => w.season),
          writes.map((w) => w.source),
        ]);
        await client.query('commit');
        result.written++;
      } catch (err) {
        await client?.query('rollback').catch(() => {});
        result.failed++;
        log({ evt: 'game_starters_failed', stage: 'write', game_id: f.game.game_id, error: String(err) });
      } finally {
        client?.release();
      }
    }
  }

  return finishWithFreshness(season, deps, result, log);
}

async function finishWithFreshness(
  season: string,
  deps: GameStartersDeps,
  result: GameStartersResult,
  log: (line: Record<string, unknown>) => void
): Promise<GameStartersResult> {
  try {
    const row = (await deps.query<{ box_date: string | null; starters_date: string | null }>(STARTERS_FRESHNESS_SQL, [season]))
      .rows[0];
    if (row?.box_date && row?.starters_date) {
      result.behindDays = Math.max(0, daysBetween(row.starters_date, row.box_date));
      if (result.behindDays >= STARTERS_BEHIND_ALERT_DAYS) {
        log({
          evt: 'game_starters_behind',
          season,
          box_date: row.box_date,
          starters_date: row.starters_date,
          behind_days: result.behindDays,
        });
      }
    } else if (row?.box_date && !row?.starters_date) {
      log({ evt: 'game_starters_behind', season, box_date: row.box_date, starters_date: null, behind_days: null });
    }
  } catch (err) {
    log({ evt: 'game_starters_failed', stage: 'freshness', error: String(err) });
  }
  log({ evt: 'game_starters_done', season, ...result });
  return result;
}
