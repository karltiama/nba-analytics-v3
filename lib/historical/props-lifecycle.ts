/**
 * Finalizes one game from pull archives the worker already wrote.
 * The pull object is player_prop_snapshots.v1. This module does not write a second copy of the provider body.
 * It publishes the analytical observation archive and, when the required pulls are present, the research artifact.
 * A missing pull is incomplete coverage. It is not an empty game.
 * requiredPullIds is the authoritative plan: every game run for the game, except a pull explicitly marked post_tip.
 * A pull supplied beside that plan is evidence the plan is short. Archiving the short plan is not complete coverage.
 * Existing preserved research rows are not recomputed.
 */

import { createHash } from 'node:crypto';
import { selectHistoricalPopulation } from '@/lib/historical/props-historical-selection';
import { publishGameArchive, PropsArchiveError, type PropsObjectStore } from '@/lib/historical/props-observation-archive';
import { PROPS_OBSERVATION_SCHEMA, type PropsObservationV1 } from '@/lib/historical/props-observation';
import { claimPublicationOwner } from '@/lib/historical/props-publication-owner';
import { publishResearchArtifact } from '@/lib/historical/props-research-archive';
import { readRestoration } from '@/lib/historical/props-source-archive';
import { materializeResearch, type ResearchGame, type ResearchArtifact } from '@/lib/historical/props-research';

export type PullCoverage = 'archived' | 'failed' | 'pending' | 'post_tip';

export type ArchivedPullRow = {
  playerId: number;
  playerName: string | null;
  teamId: number | null;
  sportsbook: string;
  propType: string;
  marketType: string;
  side: string;
  lineValue: string | null;
  oddsAmerican: number | null;
  oddsDecimal: string | null;
  impliedProbability: string | null;
  rawJsonPresent: boolean;
};

export type ArchivedPull = {
  pullRunId: string;
  coverage: PullCoverage;
  archiveKey: string | null;
  observedAt: string | null;
  controllerEnqueuedAt: string | null;
  observationClock: 'RESPONSE_RECEIVED' | null;
  rows: ArchivedPullRow[];
};

export type FinalizationStatus = 'complete' | 'empty' | 'incomplete' | 'pending' | 'ineligible' | 'failed' | 'already_preserved' | 'conflict';

export function stableObservationId(parts: string[]): string {
  const hex = createHash('sha256').update(parts.join('|'), 'utf8').digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function observationsFromPulls(gameId: number, pulls: ArchivedPull[]): PropsObservationV1[] {
  const rows: PropsObservationV1[] = [];
  for (const pull of pulls) {
    if (pull.coverage !== 'archived') continue;
    for (const row of pull.rows) {
      const clock = pull.observationClock;
      rows.push({
        schema: PROPS_OBSERVATION_SCHEMA,
        id: stableObservationId([pull.pullRunId, String(gameId), String(row.playerId), row.sportsbook, row.propType, row.side, row.lineValue ?? '']),
        gameId,
        playerId: row.playerId,
        playerName: row.playerName,
        teamId: row.teamId,
        sportsbook: row.sportsbook,
        propType: row.propType,
        marketType: row.marketType,
        side: row.side,
        lineValue: row.lineValue,
        oddsAmerican: row.oddsAmerican,
        oddsDecimal: row.oddsDecimal,
        impliedProbability: row.impliedProbability,
        fetchedAt: pull.controllerEnqueuedAt ?? pull.observedAt ?? '',
        observedAt: clock === 'RESPONSE_RECEIVED' ? pull.observedAt : null,
        observationClock: clock,
        pullRunId: pull.pullRunId,
      });
    }
  }
  return rows;
}

export function finalizationStatus(input: {
  gameStatus: string;
  requiredPullIds: string[];
  pulls: Array<Pick<ArchivedPull, 'pullRunId' | 'coverage'>>;
  observationCount: number;
}): FinalizationStatus {
  if (input.gameStatus !== 'Final') return 'ineligible';
  if (input.requiredPullIds.length === 0) return 'incomplete';
  const required = new Set(input.requiredPullIds);
  if (input.pulls.some((pull) => !required.has(pull.pullRunId) && pull.coverage !== 'post_tip')) return 'incomplete';
  const byId = new Map(input.pulls.map((pull) => [pull.pullRunId, pull.coverage]));
  if (input.requiredPullIds.some((id) => byId.get(id) === 'pending' || !byId.has(id))) {
    return input.requiredPullIds.some((id) => !byId.has(id)) ? 'incomplete' : 'pending';
  }
  if (input.requiredPullIds.some((id) => byId.get(id) === 'failed')) return 'incomplete';
  if (input.requiredPullIds.some((id) => byId.get(id) !== 'archived')) return 'incomplete';
  return input.observationCount === 0 ? 'empty' : 'complete';
}

async function populationBeforePublication(
  store: PropsObjectStore,
  gameId: string,
): Promise<'missing' | 'already_preserved' | 'conflict' | 'failed'> {
  const population = await selectHistoricalPopulation(store, gameId);
  if (population === 'missing') return 'missing';
  if (population === 'conflict') return 'conflict';
  if (population !== 'restoration') return 'failed';
  try {
    await readRestoration(store, gameId);
    return 'already_preserved';
  } catch (err) {
    if (err instanceof PropsArchiveError) return 'failed';
    throw err;
  }
}

export async function finalizeHistoricalGame(input: {
  game: ResearchGame;
  requiredPullIds: string[];
  pulls: ArchivedPull[];
  observationStore: PropsObjectStore;
  researchStore: PropsObjectStore;
}): Promise<{
  status: FinalizationStatus;
  observations: number;
  research: ResearchArtifact | null;
  publication: string | null;
}> {
  const observations = observationsFromPulls(Number(input.game.gameId), input.pulls);
  const status = finalizationStatus({
    gameStatus: input.game.status,
    requiredPullIds: input.requiredPullIds,
    pulls: input.pulls,
    observationCount: observations.length,
  });
  if (status === 'ineligible' || status === 'pending' || status === 'incomplete' || status === 'failed') {
    return { status, observations: observations.length, research: null, publication: null };
  }
  const before = await populationBeforePublication(input.researchStore, input.game.gameId);
  if (before !== 'missing') return { status: before, observations: observations.length, research: null, publication: null };
  const claim = await claimPublicationOwner(input.researchStore, input.game.gameId, 'research');
  if (claim === 'blocked') {
    return { status: 'already_preserved', observations: observations.length, research: null, publication: null };
  }
  if (claim !== 'claimed' && claim !== 'owned') {
    return { status: 'failed', observations: observations.length, research: null, publication: null };
  }
  const after = await populationBeforePublication(input.researchStore, input.game.gameId);
  if (after !== 'missing') return { status: after, observations: observations.length, research: null, publication: null };
  const published = await publishGameArchive(input.observationStore, observations);
  const research = materializeResearch({
    game: input.game,
    observations,
    sourceObjectSha256: published.pointer.objectSha256,
    sourceObservationChecksum: published.pointer.observationChecksum,
  });
  if (research.status !== 'ready') return { status, observations: observations.length, research: null, publication: null };
  const written = await publishResearchArtifact(input.researchStore, research.artifact);
  return { status, observations: observations.length, research: research.artifact, publication: written.status };
}
