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
import { buildGameArchive, publishGameArchive, PropsArchiveError, type PropsObjectStore } from '@/lib/historical/props-observation-archive';
import { PROPS_OBSERVATION_SCHEMA, type PropsObservationV1 } from '@/lib/historical/props-observation';
import { claimPublicationOwner } from '@/lib/historical/props-publication-owner';
import { encodeResearchArtifact, publishResearchArtifact } from '@/lib/historical/props-research-archive';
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
  /** Worker universe. A closing label is not itself a canonical close. */
  universe?: 'broad' | 'near_tip' | 'closing' | null;
  /** Set when the stored object could not be read. A missing response clock is not a generic failure. */
  readProblem?: 'missing' | 'invalid_clock' | 'unreadable';
  rows: ArchivedPullRow[];
};

export type FinalizationStatus =
  | 'complete'
  | 'empty'
  | 'incomplete'
  | 'pending'
  | 'ineligible'
  | 'failed'
  | 'missing_close'
  | 'outside_window'
  | 'invalid_clock'
  | 'ambiguous_clock'
  | 'already_preserved'
  | 'conflict';

/** Same bounds as isClosingEligible: T-10 is inside, T-15 and T-9 are outside. */
export const CANONICAL_CLOSING_START_MINUTES = 10;
export const CANONICAL_CLOSING_END_MINUTES = 15;

export type ClosingCoverage =
  | { kind: 'verified'; pullRunId: string }
  | { kind: 'missing' }
  | { kind: 'invalid_clock' }
  | { kind: 'outside_window' }
  | { kind: 'ambiguous' };

export function canonicalClosingInstant(tipMs: number, observedAt: string | null): boolean {
  const observed = observedAt == null ? Number.NaN : Date.parse(observedAt);
  if (!Number.isFinite(observed) || !Number.isFinite(tipMs)) return false;
  const delta = tipMs - observed;
  return delta >= CANONICAL_CLOSING_START_MINUTES * 60_000 && delta < CANONICAL_CLOSING_END_MINUTES * 60_000;
}

/**
 * A canonical close is an archived closing-universe pull whose response clock
 * falls in the closing window and that contains at least one observation.
 * An earlier pull is not used when this is missing.
 */
export function closingCoverage(input: { startTime: string; pulls: ArchivedPull[] }): ClosingCoverage {
  const tipMs = Date.parse(input.startTime);
  const closing = input.pulls.filter((pull) => pull.universe === 'closing' && pull.coverage !== 'post_tip');
  if (closing.length === 0) return { kind: 'missing' };
  if (closing.some((pull) => pull.readProblem === 'invalid_clock' || (pull.coverage === 'archived' && pull.observationClock !== 'RESPONSE_RECEIVED'))) {
    return { kind: 'invalid_clock' };
  }
  const inside = closing.filter((pull) => (
    pull.coverage === 'archived'
    && pull.observationClock === 'RESPONSE_RECEIVED'
    && pull.rows.length > 0
    && canonicalClosingInstant(tipMs, pull.observedAt)
  ));
  if (inside.length > 1) return { kind: 'ambiguous' };
  if (inside.length === 1) return { kind: 'verified', pullRunId: inside[0]!.pullRunId };
  if (closing.some((pull) => pull.coverage === 'archived' && pull.observationClock === 'RESPONSE_RECEIVED')) {
    return { kind: 'outside_window' };
  }
  return { kind: 'missing' };
}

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
  startTime: string;
  requiredPullIds: string[];
  pulls: ArchivedPull[];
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
  if (input.requiredPullIds.some((id) => byId.get(id) === 'failed')) {
    const failed = input.pulls.filter((pull) => required.has(pull.pullRunId) && pull.coverage === 'failed');
    if (failed.some((pull) => pull.universe === 'closing' && pull.readProblem === 'invalid_clock')) return 'invalid_clock';
    return 'incomplete';
  }
  if (input.requiredPullIds.some((id) => byId.get(id) !== 'archived')) return 'incomplete';
  if (input.observationCount === 0) return 'empty';
  const closing = closingCoverage({ startTime: input.startTime, pulls: input.pulls });
  if (closing.kind === 'verified') return 'complete';
  if (closing.kind === 'invalid_clock') return 'invalid_clock';
  if (closing.kind === 'outside_window') return 'outside_window';
  if (closing.kind === 'ambiguous') return 'ambiguous_clock';
  return 'missing_close';
}

async function populationBeforePublication(
  store: PropsObjectStore,
  gameId: string,
): Promise<'missing' | 'finalized' | 'already_preserved' | 'conflict' | 'failed'> {
  const population = await selectHistoricalPopulation(store, gameId);
  if (population === 'missing' || population === 'finalized') return population;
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
  canonicalClosingPullId: string | null;
}> {
  const observations = observationsFromPulls(Number(input.game.gameId), input.pulls);
  const closing = closingCoverage({ startTime: input.game.startTime, pulls: input.pulls });
  const status = finalizationStatus({
    gameStatus: input.game.status,
    startTime: input.game.startTime,
    requiredPullIds: input.requiredPullIds,
    pulls: input.pulls,
    observationCount: observations.length,
  });
  if (status !== 'complete') {
    return { status, observations: observations.length, research: null, publication: null, canonicalClosingPullId: null };
  }
  const preview = materializeResearch({
    game: input.game,
    observations,
    sourceObjectSha256: '0'.repeat(64),
    sourceObservationChecksum: '0'.repeat(64),
  });
  if (preview.status !== 'ready' || preview.artifact.completeness !== 'complete') {
    return { status: 'ambiguous_clock', observations: observations.length, research: null, publication: null, canonicalClosingPullId: null };
  }
  // Size-check both objects before any write, so a cap failure cannot leave an
  // observation archive published without its research artifact.
  buildGameArchive(observations);
  encodeResearchArtifact(preview.artifact);
  const before = await populationBeforePublication(input.researchStore, input.game.gameId);
  if (before !== 'missing' && before !== 'finalized') {
    return { status: before, observations: observations.length, research: null, publication: null, canonicalClosingPullId: null };
  }
  const claim = await claimPublicationOwner(input.researchStore, input.game.gameId, 'research');
  if (claim === 'blocked') {
    return { status: 'already_preserved', observations: observations.length, research: null, publication: null, canonicalClosingPullId: null };
  }
  if (claim !== 'claimed' && claim !== 'owned') {
    return { status: 'failed', observations: observations.length, research: null, publication: null, canonicalClosingPullId: null };
  }
  const after = await populationBeforePublication(input.researchStore, input.game.gameId);
  if (after !== 'missing' && after !== 'finalized') {
    return { status: after, observations: observations.length, research: null, publication: null, canonicalClosingPullId: null };
  }
  const published = await publishGameArchive(input.observationStore, observations);
  const research = materializeResearch({
    game: input.game,
    observations,
    sourceObjectSha256: published.pointer.objectSha256,
    sourceObservationChecksum: published.pointer.observationChecksum,
  });
  if (research.status !== 'ready' || research.artifact.completeness !== 'complete') {
    return { status: 'ambiguous_clock', observations: observations.length, research: null, publication: null, canonicalClosingPullId: null };
  }
  const written = await publishResearchArtifact(input.researchStore, research.artifact);
  return {
    status,
    observations: observations.length,
    research: research.artifact,
    publication: written.status,
    canonicalClosingPullId: closing.kind === 'verified' ? closing.pullRunId : null,
  };
}
