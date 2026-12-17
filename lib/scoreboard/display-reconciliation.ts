/**
 * Local repair plan for display.scoreboard_games rows that analytics already
 * knows are Final. Dry-run is the default. This module is not called by the
 * live scoreboard tick and does not change the polling window.
 *
 * A missing display row is not inserted. display.scoreboard_games.games_request_id
 * has to reference a real acquisition, and this repair does not invent one.
 */

import { shiftEtYmd } from '@/lib/games/status-sync-query';
import {
  SCOREBOARD_MAX_GAMES_PER_SEASON_TYPE,
  SCOREBOARD_PHYSICAL_GROWTH_BOUND_BYTES,
} from '@/lib/ops/storage-growth-bounds';
import type { StoredScoreboardGame } from './contract';

export const DISPLAY_RECONCILIATION_AUTHORIZATION_ENV = 'SCOREBOARD_DISPLAY_RECONCILIATION_AUTHORIZATION';
export const DISPLAY_REPAIR_ROLE = 'court_context_ingestion';
export const DISPLAY_REPAIR_SOURCE = 'analytics.games' as const;

export type AnalyticsFinalRecord = {
  gameId: string;
  status: string;
  etDate: string;
  seasonPhase: string;
  homeTeamId: string;
  awayTeamId: string;
  homeScore: number;
  awayScore: number;
};

export type DisplayRepairStore = {
  loadGameById(gameId: string): Promise<StoredScoreboardGame | null>;
  applyObservation(game: StoredScoreboardGame, lines: null): Promise<boolean>;
};

export type DisplayGameDecision =
  | { gameId: string; action: 'untouched'; seasonPhase: string }
  | { gameId: string; action: 'missing_source' }
  | { gameId: string; action: 'not_final'; status: string }
  | { gameId: string; action: 'identity_conflict'; seasonPhase: string }
  | { gameId: string; action: 'missing_display'; seasonPhase: string; reason: 'no archived scoreboard observation' }
  | {
      gameId: string;
      action: 'repair';
      seasonPhase: string;
      source: typeof DISPLAY_REPAIR_SOURCE;
      preserved: {
        gamesRequestId: string;
        firstObservedAt: string;
        lastObservedAt: string;
        providerStatus: string | null;
        boxCompleteness: StoredScoreboardGame['boxCompleteness'];
        seasonType: StoredScoreboardGame['seasonType'];
      };
      game: StoredScoreboardGame;
    };

export type DisplayReconciliationResult = {
  mode: 'dry-run' | 'execute';
  status: 'planned' | 'rejected' | 'storage_denied' | 'applied';
  reason?: string;
  writes: number;
  decisions: DisplayGameDecision[];
  failedGameId?: string;
};

export function displayReconciliationAuthorization(gameIds: readonly string[]): string {
  const ids = [...gameIds].sort((left, right) => {
    const delta = Number(left) - Number(right);
    return delta !== 0 ? delta : left.localeCompare(right);
  });
  return `scoreboard-display-reconciliation:${ids.join(',')}`;
}

export function acceptedDisplayRepairLogin(login: unknown): boolean {
  if (typeof login !== 'string') return false;
  const name = login.trim();
  return name === DISPLAY_REPAIR_ROLE || name.startsWith(`${DISPLAY_REPAIR_ROLE}.`);
}

/** The live collector reads yesterday, today, and tomorrow. Dates outside that window are never polled again. */
export function liveScoreboardWindow(today: string): { startDate: string; endDate: string } {
  return { startDate: shiftEtYmd(today, -1), endDate: shiftEtYmd(today, 1) };
}

export function outsideLiveScoreboardWindow(etDate: string, today: string): boolean {
  const window = liveScoreboardWindow(today);
  return etDate < window.startDate || etDate > window.endDate;
}

function sameIdentity(analytics: AnalyticsFinalRecord, display: StoredScoreboardGame): boolean {
  return analytics.homeTeamId === display.homeTeamId && analytics.awayTeamId === display.visitorTeamId;
}

function scoresMatch(analytics: AnalyticsFinalRecord, display: StoredScoreboardGame): boolean {
  return display.homeScore === analytics.homeScore && display.visitorScore === analytics.awayScore;
}

function repairedRow(display: StoredScoreboardGame, analytics: AnalyticsFinalRecord): StoredScoreboardGame {
  return {
    ...display,
    homeScore: analytics.homeScore,
    visitorScore: analytics.awayScore,
    lifecycle: 'final',
    pollingState: 'complete',
    terminalConfirmations: Math.max(display.terminalConfirmations, 1),
  };
}

export function classifyDisplayGame(input: {
  gameId: string;
  analytics: AnalyticsFinalRecord | null;
  display: StoredScoreboardGame | null;
}): DisplayGameDecision {
  const { gameId, analytics, display } = input;
  if (!analytics) return { gameId, action: 'missing_source' };
  if (analytics.status !== 'Final') return { gameId, action: 'not_final', status: analytics.status };
  if (!Number.isSafeInteger(analytics.homeScore) || !Number.isSafeInteger(analytics.awayScore)) {
    return { gameId, action: 'missing_source' };
  }
  if (!display) {
    return {
      gameId,
      action: 'missing_display',
      seasonPhase: analytics.seasonPhase,
      reason: 'no archived scoreboard observation',
    };
  }
  if (!sameIdentity(analytics, display) || analytics.etDate !== display.etDate) {
    return { gameId, action: 'identity_conflict', seasonPhase: analytics.seasonPhase };
  }
  if (display.lifecycle === 'final' && scoresMatch(analytics, display)) {
    return { gameId, action: 'untouched', seasonPhase: analytics.seasonPhase };
  }
  const game = repairedRow(display, analytics);
  return {
    gameId,
    action: 'repair',
    seasonPhase: analytics.seasonPhase,
    source: DISPLAY_REPAIR_SOURCE,
    preserved: {
      gamesRequestId: display.gamesRequestId,
      firstObservedAt: display.firstObservedAt,
      lastObservedAt: display.lastObservedAt,
      providerStatus: display.providerStatus,
      boxCompleteness: display.boxCompleteness,
      seasonType: display.seasonType,
    },
    game,
  };
}

function invalid(reason: string): DisplayReconciliationResult {
  return { mode: 'dry-run', status: 'rejected', reason, writes: 0, decisions: [] };
}

export async function reconcileDisplayGames(input: {
  mode?: 'dry-run' | 'execute';
  gameIds: readonly string[];
  authorization?: string;
  env?: NodeJS.ProcessEnv;
  login?: string;
  loadAnalytics: (gameId: string) => Promise<AnalyticsFinalRecord | null>;
  store: DisplayRepairStore;
  admit?: (boundBytes: number) => Promise<{ allowed: boolean; reason: string }>;
  boundBytes?: number;
}): Promise<DisplayReconciliationResult> {
  const mode = input.mode ?? 'dry-run';
  if (input.gameIds.length === 0) return { ...invalid('manifest is empty'), mode };
  if (input.gameIds.length > SCOREBOARD_MAX_GAMES_PER_SEASON_TYPE) {
    return { ...invalid(`manifest exceeds ${SCOREBOARD_MAX_GAMES_PER_SEASON_TYPE} games`), mode };
  }
  if (new Set(input.gameIds).size !== input.gameIds.length) {
    return { ...invalid('manifest repeats a game id'), mode };
  }

  const decisions: DisplayGameDecision[] = [];
  for (const gameId of input.gameIds) {
    const [analytics, display] = await Promise.all([
      input.loadAnalytics(gameId),
      input.store.loadGameById(gameId),
    ]);
    decisions.push(classifyDisplayGame({ gameId, analytics, display }));
  }
  const repairs = decisions.filter((row): row is Extract<DisplayGameDecision, { action: 'repair' }> => row.action === 'repair');
  if (mode === 'dry-run') return { mode, status: 'planned', writes: 0, decisions };
  if (!acceptedDisplayRepairLogin(input.login)) {
    return { mode, status: 'rejected', reason: 'display repair requires the court_context_ingestion role', writes: 0, decisions };
  }
  const expected = displayReconciliationAuthorization(input.gameIds);
  const configured = (input.env?.[DISPLAY_RECONCILIATION_AUTHORIZATION_ENV] ?? '').trim();
  if (input.authorization !== expected || configured !== expected) {
    return { mode, status: 'rejected', reason: 'display reconciliation authorization does not match this manifest', writes: 0, decisions };
  }
  if (repairs.length === 0) return { mode, status: 'applied', writes: 0, decisions };
  if (
    !Number.isSafeInteger(input.boundBytes) ||
    input.boundBytes == null ||
    input.boundBytes < 1 ||
    input.boundBytes > SCOREBOARD_PHYSICAL_GROWTH_BOUND_BYTES
  ) {
    return { mode, status: 'rejected', reason: 'repair bound is missing or above the scoreboard envelope', writes: 0, decisions };
  }
  const admission = await input.admit?.(input.boundBytes);
  if (!admission?.allowed) {
    return {
      mode,
      status: 'storage_denied',
      reason: admission?.reason ?? 'storage admission is not configured',
      writes: 0,
      decisions,
    };
  }
  let writes = 0;
  for (const repair of repairs) {
    const applied = await input.store.applyObservation(repair.game, null);
    if (!applied) {
      return { mode, status: 'rejected', reason: 'stored observation is newer than this repair', writes, decisions, failedGameId: repair.gameId };
    }
    writes += 1;
  }
  return { mode, status: 'applied', writes, decisions };
}
