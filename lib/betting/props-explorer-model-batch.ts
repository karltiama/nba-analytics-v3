/**
 * Request-scoped batch load of player prop model inputs.
 * Deduplicates by player id. Failures for one player stay null and do not
 * abort the rest of the board.
 */
import {
  getPlayerPropModelInputs,
  type PlayerPropModelInputs,
} from '@/lib/betting/player-prop-inputs';

export const MODEL_INPUT_PLAYER_CHUNK = 12;

export async function loadInputsForPlayers(
  playerIds: readonly number[],
  options?: { chunkSize?: number; asOf?: string }
): Promise<Map<number, PlayerPropModelInputs | null>> {
  const map = new Map<number, PlayerPropModelInputs | null>();
  const unique = [...new Set(playerIds.filter((id) => Number.isFinite(id)))];
  const chunkSize = options?.chunkSize ?? MODEL_INPUT_PLAYER_CHUNK;
  for (let c = 0; c < unique.length; c += chunkSize) {
    const chunk = unique.slice(c, c + chunkSize);
    await Promise.all(
      chunk.map(async (id) => {
        try {
          const inputs = await getPlayerPropModelInputs(String(id), {
            asOf: options?.asOf,
          });
          map.set(id, inputs);
        } catch {
          map.set(id, null);
        }
      })
    );
  }
  return map;
}
