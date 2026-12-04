/**
 * Recovery-only certification on top of evaluateStartersStage (M.0B §3).
 *
 * evaluateStartersStage already enforces: starter === true only, top-level team.id only,
 * exactly 5 home + 5 away, duplicate (game, team, player), canonical identity gate.
 * This layer adds what the shared stage does not check, without changing the shared
 * stage (the 2025 materializer and the parked postgame worker keep their behaviour):
 *
 *   - every provider row names this game (row.game_id), so another game's lineup
 *     can never be written under this game id;
 *   - no starter=true row belongs to a team that is neither home nor away;
 *   - ten distinct players overall (one player cannot start for both teams);
 *   - the ten writes are exactly five per side, with this game's id and season.
 *
 * A failure here is a no-write outcome. Missing data never becomes a
 * "did not start" observation: non-starters and absent games are not stored.
 */

import type { GameStarterCandidate } from '@/lib/archive/game-starters-from-lineups';
import { extractLineupRows, nestedId } from '@/lib/archive/lineups-2025';
import type { StartersStageResult } from '@/lib/postgame/starters-stage';

export type RecoveryCertifyGame = {
  gameId: string;
  season: string;
  homeTeamId: string;
  awayTeamId: string;
};

export type RecoveryCertifyReason =
  | 'stage_not_ready'
  | 'payload_empty'
  | 'payload_game_id_missing'
  | 'payload_game_mismatch'
  | 'foreign_team_starter'
  | 'write_count'
  | 'side_count'
  | 'duplicate_player'
  | 'write_identity_mismatch';

export type RecoveryCertification =
  | { ok: true; writes: GameStarterCandidate[] }
  | { ok: false; reason: RecoveryCertifyReason; detail: string };

function fail(reason: RecoveryCertifyReason, detail: string): RecoveryCertification {
  return { ok: false, reason, detail };
}

function idString(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'string' && value.trim() !== '') return value.trim();
  return null;
}

export function certifyRecoveryLineup(input: {
  game: RecoveryCertifyGame;
  payload: unknown;
  stage: StartersStageResult;
}): RecoveryCertification {
  const { game, payload, stage } = input;
  if (stage.status !== 'READY') return fail('stage_not_ready', `status=${stage.status} reason=${stage.reasonCode}`);

  const rows = extractLineupRows(payload);
  if (rows.length === 0) return fail('payload_empty', 'provider payload has no lineup rows');

  for (const row of rows) {
    const rowGame = idString(row.game_id);
    if (rowGame == null) return fail('payload_game_id_missing', 'a provider lineup row has no game_id');
    if (rowGame !== game.gameId) return fail('payload_game_mismatch', `row game_id ${rowGame} is not ${game.gameId}`);
    if (row.starter === true) {
      const team = nestedId(row.team);
      if (team !== game.homeTeamId && team !== game.awayTeamId) {
        return fail('foreign_team_starter', `starter row for team ${team ?? 'null'} is neither home nor away`);
      }
    }
  }

  const writes = stage.writes;
  if (writes.length !== 10) return fail('write_count', `expected 10 writes, got ${writes.length}`);
  const home = writes.filter((w) => w.teamId === game.homeTeamId).length;
  const away = writes.filter((w) => w.teamId === game.awayTeamId).length;
  if (home !== 5 || away !== 5) return fail('side_count', `home=${home} away=${away}`);
  if (new Set(writes.map((w) => w.playerId)).size !== 10) {
    return fail('duplicate_player', 'the same player is listed more than once across both teams');
  }
  for (const w of writes) {
    if (w.gameId !== game.gameId || w.season !== game.season) {
      return fail('write_identity_mismatch', `write for ${w.gameId}/${w.season} under ${game.gameId}/${game.season}`);
    }
  }
  return { ok: true, writes };
}
