/**
 * Scheduled statistical gap reconciliation.
 *
 * The nightly handler only ingests yesterday and today. This module finds older
 * current-season games that are still statistically incomplete and, when the
 * operator flag is exactly "1", feeds one certified recovery batch.
 *
 * It does not accept dates or game ids from the Lambda event. The manual path
 * still requires STATISTICAL_RECOVERY_AUTHORIZATION. There is no stored
 * completeness flag on analytics.games. Five participating players on each
 * side is a coverage floor, not proof that every player row was stored.
 * The acquisition ledger records the archived response checksum; it does not
 * record which player ids were written, so discovery cannot treat a ledger
 * row as exact completeness without a second table. Period rows and advanced
 * ratings are outside this decision.
 *
 * Games absent from analytics.games are not discovered. Games older than the
 * 14-day lookback are not recovered here. Archive IAM is season 2026 only.
 */

import { CURRENT_SEASON_BOX_OPERATION_CAP_BYTES } from '../../lib/ops/storage-budget';
import { statisticalRecoveryPhysicalBound } from '../../lib/ops/storage-growth-bounds';
import { RECOVERY_MIN_PARTICIPATING_PLAYERS } from './box-completeness';
import { RECOVERY_MAX_GAMES, RECOVERY_MAX_WINDOW_DAYS, inclusiveEtDays, planRecovery, type RecoveryPlan } from './recovery-plan';
import { classifyServingGame, etDateOfProviderGame, type ServingIneligibleReason } from './season-eligibility';
import type { ProviderGame } from './recovery-select';

export const AUTOMATIC_RECONCILIATION_ENV = 'AUTOMATIC_STATISTICAL_RECONCILIATION';
/** Tipoff must be this far in the past before a non-final game is even examined. */
export const GAP_GRACE_MINUTES = 180;
/** Calendar days before yesterday. Yesterday and today stay on the ordinary nightly path. */
export const GAP_LOOKBACK_DAYS = 14;
export const GAP_NIGHTLY_PRIORITY_DAYS = 1;
export const GAP_MAX_CANDIDATES = 48;
/**
 * Classification windows. A 14-day lookback holds at most eight 2-day windows,
 * so a blocked head cannot hide every later candidate inside one invocation.
 */
export const GAP_MAX_WINDOWS = 8;
/** One certified write, plus one continuation that drops games the writer rejected. */
export const GAP_MAX_WRITE_BATCHES = 2;
export const GAP_MAX_GAMES_PER_INVOCATION = RECOVERY_MAX_GAMES;
/** Leave this much time before the handler deadline for settlement and cleanup. */
export const GAP_DEADLINE_RESERVE_MS = 45_000;
/** Session advisory lock. It is not a storage reservation and it is not released by hand from outside this invocation. */
export const AUTOMATIC_RECONCILIATION_LOCK_KEY = 81420261102;
export const ESSENTIAL_PARTICIPANTS_PER_TEAM = RECOVERY_MIN_PARTICIPATING_PLAYERS;
export const ESSENTIAL_TEAM_COUNTING_ROWS = 2;

const PARTICIPATED_MINUTES_SQL = `
  (
    btrim(l.minutes) ~ '^[1-9][0-9]*$'
    or (
      btrim(l.minutes) ~ '^[0-9]+:[0-9]{2}$'
      and btrim(l.minutes) !~ '^0+:00$'
    )
  )`;

/**
 * Bounded by analytics_games_season_start_idx (season, start_time).
 * Player counts use the player-log primary key. Each team-stat count is a
 * primary-key lookup on (team_id, game_id). One player log is not enough.
 */
export const GAP_CANDIDATE_SQL = `
  /* automatic-statistical-gap-candidates */
  with scoped as (
    select
      g.game_id,
      g.start_time,
      g.status,
      coalesce(g.season_phase, 'UNCLASSIFIED') as season_phase,
      g.home_team_id,
      g.away_team_id,
      to_char(timezone('America/New_York', g.start_time), 'YYYY-MM-DD') as et_date,
      (timezone('America/New_York', g.start_time))::date
        = (timezone('America/New_York', now()))::date - ($2::int + 1) as at_lookback_edge
    from analytics.games g
    where g.season = $1
      and g.start_time is not null
      and g.start_time >= (((timezone('America/New_York', now()))::date - ($2::int + 1))::timestamp at time zone 'America/New_York')
      and g.start_time < (((timezone('America/New_York', now()))::date - ${GAP_NIGHTLY_PRIORITY_DAYS})::timestamp at time zone 'America/New_York')
      and g.start_time < now() - make_interval(mins => $3::int)
      and coalesce(g.season_phase, 'UNCLASSIFIED') <> 'PRESEASON'
      and g.game_id ~ '^[1-9][0-9]+$'
      and (timezone('America/New_York', g.start_time))::date >= $4::date
  ),
  counted as (
    select
      s.game_id,
      s.start_time,
      s.status,
      s.season_phase,
      s.home_team_id,
      s.away_team_id,
      s.et_date,
      s.at_lookback_edge,
      coalesce((
        select count(*)::int
        from analytics.player_game_logs l
        where l.game_id = s.game_id
          and l.team_id = s.home_team_id
          and ${PARTICIPATED_MINUTES_SQL}
      ), 0) as home_participants,
      coalesce((
        select count(*)::int
        from analytics.player_game_logs l
        where l.game_id = s.game_id
          and l.team_id = s.away_team_id
          and ${PARTICIPATED_MINUTES_SQL}
      ), 0) as away_participants,
      coalesce((
        select count(*)::int
        from analytics.player_game_logs l
        where l.game_id = s.game_id
      ), 0) as player_log_count,
      coalesce((
        select count(*)::int
        from analytics.team_game_stats t
        where t.team_id = s.home_team_id and t.game_id = s.game_id
      ), 0) + coalesce((
        select count(*)::int
        from analytics.team_game_stats t
        where t.team_id = s.away_team_id and t.game_id = s.game_id
      ), 0) as team_counting_rows
    from scoped s
  )
  select *
  from counted
  where not (
    lower(btrim(coalesce(status, ''))) = 'final'
    and home_participants >= ${ESSENTIAL_PARTICIPANTS_PER_TEAM}
    and away_participants >= ${ESSENTIAL_PARTICIPANTS_PER_TEAM}
    and team_counting_rows = ${ESSENTIAL_TEAM_COUNTING_ROWS}
  )
  order by start_time, game_id
  limit $5`;

export const GAP_LOCK_SQL = 'select pg_try_advisory_lock($1::bigint) as locked';
export const GAP_UNLOCK_SQL = 'select pg_advisory_unlock($1::bigint) as unlocked';

export type GapKind =
  | 'past_tip_not_final'
  | 'final_missing_player_logs'
  | 'final_partial_player_logs'
  | 'final_missing_team_stats'
  | 'final_incomplete_counting';

export type GapCandidate = {
  gameId: number;
  etDate: string;
  startTime: string;
  status: string;
  seasonPhase: string;
  homeTeamId: string;
  awayTeamId: string;
  homeParticipants: number;
  awayParticipants: number;
  playerLogCount: number;
  teamCountingRows: number;
  atLookbackEdge: boolean;
  kind: GapKind;
};

export type Lifecycle =
  | 'provider_final'
  | 'rescheduled_final'
  | 'live'
  | 'delayed'
  | 'postponed'
  | 'cancelled'
  | 'rescheduled'
  | 'awaiting_final'
  | 'ineligible'
  | 'absent'
  | 'duplicate';

export type ConfirmedFinal = {
  gameId: number;
  etDate: string;
  homeTeamId: number;
  awayTeamId: number;
  homeScore: number;
  awayScore: number;
  lifecycle: 'provider_final' | 'rescheduled_final';
  seasonPhaseHint: string;
};

export type GapReconciliationReport = {
  enabled: true;
  origin: 'scheduled_reconciliation';
  success: boolean;
  failureVisible: boolean;
  outcome: string;
  reason: string;
  candidates: number;
  eligibleIncomplete: number;
  recoveredGameIds: number[];
  awaitingFinalGameIds: number[];
  liveGameIds: number[];
  delayedGameIds: number[];
  postponedGameIds: number[];
  cancelledGameIds: number[];
  rescheduledGameIds: number[];
  ineligibleGameIds: number[];
  deferredGameIds: number[];
  blockedCandidateIds: number[];
  repeatedBlockedHead: boolean;
  backlogRemaining: number;
  backlogDirection: 'none' | 'shrinking' | 'unchanged' | 'blocked';
  discoveryTruncated: boolean;
  lookbackEdge: boolean;
  windowsExamined: number;
  writeBatches: number;
  providerListings: number;
  admissionRefused: boolean;
  archiveFailure: boolean;
  writeFailure: boolean;
  deadlineExhausted: boolean;
  writesCommitted: boolean;
};

type Queryable = {
  query: (sql: string, values?: readonly unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;
};

export function automaticReconciliationEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[AUTOMATIC_RECONCILIATION_ENV] === '1';
}

export function reconciliationPastDeadline(nowMs: number, deadlineMs: number | undefined): boolean {
  if (deadlineMs == null) return false;
  return nowMs > deadlineMs - GAP_DEADLINE_RESERVE_MS;
}

/** Provider calls stop this far before the handler deadline so settlement still has the reserve. */
export function recoveryFetchDeadline(runDeadlineMs: number | undefined): number | undefined {
  if (runDeadlineMs == null) return undefined;
  return runDeadlineMs - GAP_DEADLINE_RESERVE_MS;
}

export function essentialCountingComplete(row: {
  status: string;
  homeParticipants: number;
  awayParticipants: number;
  teamCountingRows: number;
}): boolean {
  return (
    row.status.trim().toLowerCase() === 'final' &&
    row.homeParticipants >= ESSENTIAL_PARTICIPANTS_PER_TEAM &&
    row.awayParticipants >= ESSENTIAL_PARTICIPANTS_PER_TEAM &&
    row.teamCountingRows === ESSENTIAL_TEAM_COUNTING_ROWS
  );
}

function gapKind(row: {
  status: string;
  homeParticipants: number;
  awayParticipants: number;
  playerLogCount: number;
  teamCountingRows: number;
}): GapKind {
  if (row.status.trim().toLowerCase() !== 'final') return 'past_tip_not_final';
  const playersShort =
    row.homeParticipants < ESSENTIAL_PARTICIPANTS_PER_TEAM || row.awayParticipants < ESSENTIAL_PARTICIPANTS_PER_TEAM;
  const teamsShort = row.teamCountingRows !== ESSENTIAL_TEAM_COUNTING_ROWS;
  if (playersShort && teamsShort) return 'final_incomplete_counting';
  if (playersShort && row.playerLogCount === 0) return 'final_missing_player_logs';
  if (playersShort) return 'final_partial_player_logs';
  return 'final_missing_team_stats';
}

function integerField(value: unknown): number | null {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (typeof value === 'string' && /^[0-9]+$/.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  return null;
}

export function candidateFromRow(row: Record<string, unknown>): GapCandidate | null {
  const gameId = integerField(row.game_id);
  const etDate = typeof row.et_date === 'string' ? row.et_date : '';
  if (gameId == null || gameId <= 0 || !/^\d{4}-\d{2}-\d{2}$/.test(etDate)) return null;
  const homeParticipants = integerField(row.home_participants) ?? 0;
  const awayParticipants = integerField(row.away_participants) ?? 0;
  const playerLogCount = integerField(row.player_log_count) ?? 0;
  const teamCountingRows = integerField(row.team_counting_rows) ?? 0;
  const status = typeof row.status === 'string' ? row.status : '';
  const parsed = {
    status,
    homeParticipants,
    awayParticipants,
    playerLogCount,
    teamCountingRows,
  };
  if (essentialCountingComplete(parsed)) return null;
  return {
    gameId,
    etDate,
    startTime: row.start_time instanceof Date ? row.start_time.toISOString() : String(row.start_time ?? ''),
    status,
    seasonPhase: typeof row.season_phase === 'string' ? row.season_phase : 'UNCLASSIFIED',
    homeTeamId: String(row.home_team_id ?? ''),
    awayTeamId: String(row.away_team_id ?? ''),
    homeParticipants,
    awayParticipants,
    playerLogCount,
    teamCountingRows,
    atLookbackEdge: row.at_lookback_edge === true,
    kind: gapKind(parsed),
  };
}

/** Incomplete finals are examined before non-finals, so a postponed row cannot occupy every window. */
export function orderGapCandidates(candidates: readonly GapCandidate[]): GapCandidate[] {
  return [...candidates].sort((left, right) => {
    const leftRank = left.kind === 'past_tip_not_final' ? 1 : 0;
    const rightRank = right.kind === 'past_tip_not_final' ? 1 : 0;
    if (leftRank !== rightRank) return leftRank - rightRank;
    const time = left.startTime.localeCompare(right.startTime);
    if (time !== 0) return time;
    return left.gameId - right.gameId;
  });
}

export function takeStoredWindow(
  candidates: readonly GapCandidate[],
  startIndex: number
): { games: GapCandidate[]; nextIndex: number } | null {
  if (startIndex >= candidates.length) return null;
  const first = candidates[startIndex];
  const games: GapCandidate[] = [];
  let index = startIndex;
  while (index < candidates.length && games.length < RECOVERY_MAX_GAMES) {
    const candidate = candidates[index];
    const span = inclusiveEtDays(first.etDate, candidate.etDate);
    if (span < 1 || span > RECOVERY_MAX_WINDOW_DAYS) break;
    games.push(candidate);
    index += 1;
  }
  if (games.length === 0) return null;
  return { games, nextIndex: index };
}

function statusLifecycle(status: string, dateMoved: boolean): Lifecycle {
  const text = status.trim().toLowerCase();
  if (text === 'final') return dateMoved ? 'rescheduled_final' : 'provider_final';
  if (text.includes('postpon')) return 'postponed';
  if (text.includes('cancel')) return 'cancelled';
  if (text.includes('delay')) return 'delayed';
  if (/in progress|live|qtr|quarter|halftime|overtime|\bot\b/.test(text)) return 'live';
  if (dateMoved) return 'rescheduled';
  return 'awaiting_final';
}

function sameProviderIdentity(left: ProviderGame, right: ProviderGame): boolean {
  return (
    left.status === right.status &&
    left.date === right.date &&
    String(left.season) === String(right.season) &&
    left.home_team_score === right.home_team_score &&
    left.visitor_team_score === right.visitor_team_score &&
    left.home_team?.id === right.home_team?.id &&
    left.visitor_team?.id === right.visitor_team?.id
  );
}

export function classifyProviderCandidate(
  candidate: GapCandidate,
  games: readonly ProviderGame[]
): {
  lifecycle: Lifecycle;
  writable: ConfirmedFinal | null;
  reason: string;
} {
  const rows = games.filter((game) => game.id === candidate.gameId);
  if (rows.length === 0) return { lifecycle: 'absent', writable: null, reason: 'game_absent' };
  if (rows.some((row) => !sameProviderIdentity(row, rows[0]))) {
    return { lifecycle: 'duplicate', writable: null, reason: 'duplicate_game_row' };
  }
  const game = rows[0];
  const serving = classifyServingGame({
    game,
    requestedSeasonType: 'regular',
    expectedSeason: 2026,
  });
  if (!serving.eligible) {
    return { lifecycle: 'ineligible', writable: null, reason: serving.reason };
  }
  const etDate = etDateOfProviderGame(game);
  if (etDate == null) return { lifecycle: 'awaiting_final', writable: null, reason: 'invalid_provider_date' };
  const dateMoved = etDate !== candidate.etDate;
  const lifecycle = statusLifecycle(String(game.status ?? ''), dateMoved);
  if (lifecycle !== 'provider_final' && lifecycle !== 'rescheduled_final') {
    return { lifecycle, writable: null, reason: lifecycle };
  }
  const homeTeamId = game.home_team?.id;
  const awayTeamId = game.visitor_team?.id;
  const homeScore = game.home_team_score;
  const awayScore = game.visitor_team_score;
  if (
    typeof homeTeamId !== 'number' ||
    typeof awayTeamId !== 'number' ||
    homeTeamId === awayTeamId ||
    typeof homeScore !== 'number' ||
    typeof awayScore !== 'number' ||
    !Number.isSafeInteger(homeScore) ||
    !Number.isSafeInteger(awayScore) ||
    homeScore < 0 ||
    awayScore < 0
  ) {
    return { lifecycle: 'awaiting_final', writable: null, reason: 'provider_final_incomplete' };
  }
  return {
    lifecycle,
    reason: lifecycle,
    writable: {
      gameId: candidate.gameId,
      etDate,
      homeTeamId,
      awayTeamId,
      homeScore,
      awayScore,
      lifecycle,
      seasonPhaseHint: candidate.seasonPhase,
    },
  };
}

export function fitCertifiedWindow(games: readonly ConfirmedFinal[]): {
  selected: ConfirmedFinal[];
  deferred: ConfirmedFinal[];
} {
  const ordered = [...games].sort((left, right) => left.etDate.localeCompare(right.etDate) || left.gameId - right.gameId);
  if (ordered.length === 0) return { selected: [], deferred: [] };
  const start = ordered[0].etDate;
  const selected: ConfirmedFinal[] = [];
  const deferred: ConfirmedFinal[] = [];
  for (const game of ordered) {
    const nextBound = statisticalRecoveryPhysicalBound(selected.length + 1);
    const overRecoveryCap = nextBound > CURRENT_SEASON_BOX_OPERATION_CAP_BYTES;
    if (
      selected.length >= RECOVERY_MAX_GAMES ||
      inclusiveEtDays(start, game.etDate) > RECOVERY_MAX_WINDOW_DAYS ||
      overRecoveryCap
    ) {
      deferred.push(game);
    } else {
      selected.push(game);
    }
  }
  return { selected, deferred };
}

export function buildScheduledRecoveryPlan(games: readonly ConfirmedFinal[], env: NodeJS.ProcessEnv): RecoveryPlan {
  const ordered = [...games].sort((left, right) => left.gameId - right.gameId);
  const dates = ordered.map((game) => game.etDate).sort();
  const event = {
    recovery: {
      origin: 'scheduled_reconciliation',
      seasonStartYear: 2026,
      startDate: dates[0],
      endDate: dates[dates.length - 1],
      gameIds: ordered.map((game) => game.gameId),
      expected: ordered.map((game) => ({
        gameId: game.gameId,
        homeTeamId: game.homeTeamId,
        awayTeamId: game.awayTeamId,
        homeScore: game.homeScore,
        awayScore: game.awayScore,
      })),
    },
  };
  return planRecovery(event, env);
}

function emptyReport(outcome: string, reason: string, success: boolean, failureVisible: boolean): GapReconciliationReport {
  return {
    enabled: true,
    origin: 'scheduled_reconciliation',
    success,
    failureVisible,
    outcome,
    reason,
    candidates: 0,
    eligibleIncomplete: 0,
    recoveredGameIds: [],
    awaitingFinalGameIds: [],
    liveGameIds: [],
    delayedGameIds: [],
    postponedGameIds: [],
    cancelledGameIds: [],
    rescheduledGameIds: [],
    ineligibleGameIds: [],
    deferredGameIds: [],
    blockedCandidateIds: [],
    repeatedBlockedHead: false,
    backlogRemaining: 0,
    backlogDirection: 'none',
    discoveryTruncated: false,
    lookbackEdge: false,
    windowsExamined: 0,
    writeBatches: 0,
    providerListings: 0,
    admissionRefused: false,
    archiveFailure: false,
    writeFailure: false,
    deadlineExhausted: false,
    writesCommitted: false,
  };
}

function pushId(bucket: number[], gameId: number): void {
  if (!bucket.includes(gameId)) bucket.push(gameId);
}

function applyLifecycle(
  report: GapReconciliationReport,
  gameId: number,
  lifecycle: Lifecycle
): void {
  if (lifecycle === 'live') pushId(report.liveGameIds, gameId);
  else if (lifecycle === 'delayed') pushId(report.delayedGameIds, gameId);
  else if (lifecycle === 'postponed') pushId(report.postponedGameIds, gameId);
  else if (lifecycle === 'cancelled') pushId(report.cancelledGameIds, gameId);
  else if (lifecycle === 'rescheduled' || lifecycle === 'rescheduled_final') pushId(report.rescheduledGameIds, gameId);
  else if (lifecycle === 'awaiting_final') pushId(report.awaitingFinalGameIds, gameId);
  else if (lifecycle === 'ineligible' || lifecycle === 'duplicate' || lifecycle === 'absent') pushId(report.ineligibleGameIds, gameId);
  if (lifecycle !== 'provider_final' && lifecycle !== 'rescheduled_final') pushId(report.blockedCandidateIds, gameId);
}

function finishDirection(report: GapReconciliationReport, eligibleAtStart: number, oldestId: number | null): void {
  report.backlogRemaining = Math.max(0, eligibleAtStart - report.recoveredGameIds.length);
  report.repeatedBlockedHead = oldestId != null && report.blockedCandidateIds.includes(oldestId) && !report.recoveredGameIds.includes(oldestId);
  if (eligibleAtStart === 0) report.backlogDirection = 'none';
  else if (report.recoveredGameIds.length > 0 && report.backlogRemaining < eligibleAtStart) report.backlogDirection = 'shrinking';
  else if (report.recoveredGameIds.length === 0 && report.repeatedBlockedHead) report.backlogDirection = 'blocked';
  else report.backlogDirection = 'unchanged';
}

function rejectionIds(body: Record<string, unknown>): number[] {
  const rejected = body.rejected;
  if (!Array.isArray(rejected)) return [];
  const ids: number[] = [];
  for (const item of rejected) {
    if (item == null || typeof item !== 'object') continue;
    const gameId = integerField((item as { gameId?: unknown }).gameId);
    if (gameId != null) ids.push(gameId);
  }
  return ids;
}

function cleanUncommittedRejection(body: Record<string, unknown>): boolean {
  if (body.ambiguous === true) return false;
  if (body.writesCommitted !== false) return false;
  if (body.reservationReleased !== true) return false;
  const committed = Array.isArray(body.committedGameIds) ? body.committedGameIds : [];
  return committed.length === 0;
}

function failureKind(body: Record<string, unknown>): 'admission' | 'archive' | 'write' | null {
  if (body.storageDenied === true || body.status === 'storage_denied') return 'admission';
  const rejected = Array.isArray(body.rejected) ? body.rejected : [];
  const reasons = rejected.map((item) =>
    item != null && typeof item === 'object' ? String((item as { reason?: unknown }).reason ?? '') : ''
  );
  if (reasons.some((reason) => reason.includes('archive'))) return 'archive';
  if (body.writesCommitted === true) return null;
  return 'write';
}

export async function runAutomaticGapReconciliation(deps: {
  env: NodeJS.ProcessEnv;
  query: Queryable['query'];
  nowMs: number;
  deadlineMs?: number;
  seasonStartYear: number;
  regularSeasonOpen: string;
  tryLock: () => Promise<boolean>;
  unlock: () => Promise<void>;
  preflight: (plan: RecoveryPlan) => Promise<{ games: ProviderGame[]; pages: number }>;
  recover: (plan: RecoveryPlan) => Promise<{ statusCode: number; body: Record<string, unknown> }>;
}): Promise<GapReconciliationReport> {
  if (reconciliationPastDeadline(deps.nowMs, deps.deadlineMs)) {
    const report = emptyReport('deadline', 'automatic reconciliation skipped to leave time for settlement', false, true);
    report.deadlineExhausted = true;
    return report;
  }
  if (deps.seasonStartYear !== 2026) {
    return emptyReport('season_rejected', 'scheduled reconciliation stays on the 2026 recovery season', false, true);
  }
  let locked = false;
  try {
    locked = await deps.tryLock();
    if (!locked) {
      return emptyReport('concurrent', 'another reconciliation invocation holds the advisory lock', false, false);
    }
    const loaded = await deps.query(GAP_CANDIDATE_SQL, [
      String(deps.seasonStartYear),
      GAP_LOOKBACK_DAYS,
      GAP_GRACE_MINUTES,
      deps.regularSeasonOpen,
      GAP_MAX_CANDIDATES,
    ]);
    const candidates: GapCandidate[] = [];
    for (const row of loaded.rows) {
      const candidate = candidateFromRow(row);
      if (candidate) candidates.push(candidate);
    }
    const ordered = orderGapCandidates(candidates);
    const report = emptyReport('no_incomplete_games', 'no older incomplete current-season games', true, false);
    report.candidates = ordered.length;
    report.eligibleIncomplete = ordered.length;
    report.discoveryTruncated = loaded.rows.length >= GAP_MAX_CANDIDATES;
    report.lookbackEdge = ordered.some((candidate) => candidate.atLookbackEdge);
    if (ordered.length === 0) return report;

    let index = 0;
    let selected: ConfirmedFinal[] = [];
    while (index < ordered.length && report.windowsExamined < GAP_MAX_WINDOWS && selected.length === 0) {
      if (reconciliationPastDeadline(Date.now(), deps.deadlineMs)) {
        report.deadlineExhausted = true;
        report.outcome = 'deadline';
        report.reason = 'deadline reached before a writable window was recovered';
        report.success = false;
        report.failureVisible = true;
        for (const candidate of ordered.slice(index)) pushId(report.deferredGameIds, candidate.gameId);
        break;
      }
      const window = takeStoredWindow(ordered, index);
      if (!window) break;
      index = window.nextIndex;
      report.windowsExamined += 1;
      let plan: RecoveryPlan;
      try {
        plan = buildScheduledRecoveryPlan(
          window.games.map((candidate) => ({
            gameId: candidate.gameId,
            etDate: candidate.etDate,
            homeTeamId: 1,
            awayTeamId: 2,
            homeScore: 1,
            awayScore: 0,
            lifecycle: 'provider_final',
            seasonPhaseHint: candidate.seasonPhase,
          })),
          deps.env
        );
      } catch (error) {
        for (const candidate of window.games) pushId(report.deferredGameIds, candidate.gameId);
        report.reason = error instanceof Error ? error.message : 'candidate window is not a valid recovery plan';
        continue;
      }
      const preflight = await deps.preflight(plan);
      report.providerListings += 1;
      const writable: ConfirmedFinal[] = [];
      for (const candidate of window.games) {
        const classified = classifyProviderCandidate(candidate, preflight.games);
        applyLifecycle(report, candidate.gameId, classified.lifecycle);
        if (classified.writable) writable.push(classified.writable);
        else pushId(report.deferredGameIds, candidate.gameId);
      }
      const fitted = fitCertifiedWindow(writable);
      for (const game of fitted.deferred) pushId(report.deferredGameIds, game.gameId);
      selected = fitted.selected;
    }
    for (const candidate of ordered.slice(index)) pushId(report.deferredGameIds, candidate.gameId);

    if (report.deadlineExhausted && selected.length === 0) {
      finishDirection(report, ordered.length, ordered[0]?.gameId ?? null);
      return report;
    }
    if (selected.length === 0) {
      report.success = !report.failureVisible;
      report.outcome = report.postponedGameIds.length > 0 && report.blockedCandidateIds.length === report.postponedGameIds.length
        ? 'postponed'
        : report.liveGameIds.length > 0
          ? 'live'
          : report.awaitingFinalGameIds.length > 0
            ? 'awaiting_final'
            : 'no_writable_games';
      report.reason = 'provider lifecycle did not confirm a Final game that can be recovered in this invocation';
      report.writesCommitted = false;
      finishDirection(report, ordered.length, ordered[0]?.gameId ?? null);
      return report;
    }

    let pending = selected;
    while (pending.length > 0 && report.writeBatches < GAP_MAX_WRITE_BATCHES) {
      if (reconciliationPastDeadline(Date.now(), deps.deadlineMs)) {
        report.deadlineExhausted = true;
        report.success = false;
        report.failureVisible = true;
        report.outcome = 'deadline';
        report.reason = 'deadline reached before the recovery batch finished';
        for (const game of pending) pushId(report.deferredGameIds, game.gameId);
        break;
      }
      const batch = fitCertifiedWindow(pending).selected;
      const plan = buildScheduledRecoveryPlan(batch, deps.env);
      report.writeBatches += 1;
      const result = await deps.recover(plan);
      const body = result.body;
      const kind = failureKind(body);
      if (body.writesCommitted === true) {
        const committed = Array.isArray(body.committedGameIds)
          ? body.committedGameIds.map((id) => integerField(id)).filter((id): id is number => id != null)
          : batch.map((game) => game.gameId);
        for (const gameId of committed) pushId(report.recoveredGameIds, gameId);
        report.writesCommitted = true;
        pending = [];
        break;
      }
      if (kind === 'admission') {
        report.admissionRefused = true;
        report.success = false;
        report.failureVisible = true;
        report.outcome = 'admission_refused';
        report.reason = typeof body.admissionReason === 'string' ? body.admissionReason : 'storage admission refused automatic reconciliation';
        for (const game of pending) pushId(report.deferredGameIds, game.gameId);
        break;
      }
      if (kind === 'archive') {
        report.archiveFailure = true;
        report.success = false;
        report.failureVisible = true;
        report.outcome = 'archive_failed';
        report.reason = 'archive failed before relational writes';
        for (const game of pending) pushId(report.deferredGameIds, game.gameId);
        break;
      }
      report.writeFailure = true;
      if (!cleanUncommittedRejection(body)) {
        report.success = false;
        report.failureVisible = true;
        report.outcome = body.ambiguous === true ? 'ambiguous' : 'write_failed';
        report.reason = typeof body.reason === 'string' ? body.reason : 'statistical recovery did not commit';
        for (const game of pending) pushId(report.deferredGameIds, game.gameId);
        pending = [];
        break;
      }
      const rejected = new Set(rejectionIds(body));
      const retry = pending.filter((game) => !rejected.has(game.gameId));
      for (const gameId of rejected) pushId(report.deferredGameIds, gameId);
      if (retry.length === 0 || retry.length === pending.length || report.writeBatches >= GAP_MAX_WRITE_BATCHES) {
        report.success = false;
        report.failureVisible = true;
        report.outcome = 'write_failed';
        report.reason = typeof body.reason === 'string' ? body.reason : 'statistical recovery did not commit';
        for (const game of retry) pushId(report.deferredGameIds, game.gameId);
        pending = [];
        break;
      }
      pending = retry;
    }

    if (report.failureVisible) {
      report.success = false;
    } else if (report.writesCommitted && report.recoveredGameIds.length === selected.length) {
      report.success = true;
      report.outcome = 'recovered';
      report.reason = 'certified recovery committed the provider-confirmed games';
    } else if (report.writesCommitted) {
      report.success = false;
      report.failureVisible = true;
      report.outcome = 'partial_failure';
      report.reason = 'part of the confirmed window did not commit';
    } else {
      report.success = false;
      report.failureVisible = true;
      if (report.outcome === 'no_incomplete_games') {
        report.outcome = 'write_failed';
        report.reason = 'statistical recovery did not commit';
      }
    }
    finishDirection(report, ordered.length, ordered[0]?.gameId ?? null);
    return report;
  } catch (error) {
    const report = emptyReport('provider_failed', error instanceof Error ? error.message : 'automatic reconciliation failed', false, true);
    report.writeFailure = true;
    return report;
  } finally {
    if (locked) await deps.unlock();
  }
}

export function gapInvocationId(base: string): string {
  const trimmed = base.trim();
  return `${trimmed}:gap-reconciliation`;
}

/** Internal event for the certified planner. It is not copied from the Lambda event. */
export function scheduledRecoveryEvent(plan: RecoveryPlan): {
  recovery: {
    origin: 'scheduled_reconciliation';
    seasonStartYear: RecoveryPlan['seasonStartYear'];
    startDate: string;
    endDate: string;
    gameIds: number[];
    expected: RecoveryPlan['expected'];
  };
} {
  return {
    recovery: {
      origin: 'scheduled_reconciliation',
      seasonStartYear: plan.seasonStartYear,
      startDate: plan.startDate,
      endDate: plan.endDate,
      gameIds: [...plan.gameIds],
      expected: plan.expected.map((item) => ({ ...item })),
    },
  };
}

export type IneligibleReason = ServingIneligibleReason;
