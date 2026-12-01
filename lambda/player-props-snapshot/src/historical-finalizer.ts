/**
 * Deployable entry for historical finalization.
 * The handler stays disabled. A dry run calls the existing finalizer for one injected game.
 * This file is not an EventBridge target and it does not open production storage.
 */
import { finalizeHistoricalGame, type ArchivedPull } from '@/lib/historical/props-lifecycle';
import type { PropsObjectStore } from '@/lib/historical/props-observation-archive';
import type { ResearchGame } from '@/lib/historical/props-research';

const MAX_GAMES_PER_RUN = 1;

export async function runHistoricalFinalizer(input: {
  env?: NodeJS.ProcessEnv;
  game?: ResearchGame;
  requiredPullIds?: string[];
  pulls?: ArchivedPull[];
  observationStore?: PropsObjectStore;
  researchStore?: PropsObjectStore;
}): Promise<{ status: 'disabled' | 'ineligible' | 'pending' | 'incomplete' | 'failed' | 'empty' | 'complete'; processed: number }> {
  const env = input.env ?? process.env;
  if (env.HISTORICAL_FINALIZER !== 'dry_run') return { status: 'disabled', processed: 0 };
  if (!input.game || !input.requiredPullIds || !input.pulls || !input.observationStore || !input.researchStore) {
    return { status: 'disabled', processed: 0 };
  }
  const result = await finalizeHistoricalGame({
    game: input.game,
    requiredPullIds: input.requiredPullIds.slice(0, MAX_GAMES_PER_RUN === 1 ? input.requiredPullIds.length : 0),
    pulls: input.pulls,
    observationStore: input.observationStore,
    researchStore: input.researchStore,
  });
  return { status: result.status, processed: 1 };
}

export async function handler(): Promise<{ status: 'disabled'; processed: 0 }> {
  return { status: 'disabled', processed: 0 };
}
