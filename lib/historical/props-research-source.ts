/**
 * Postgres remains the research source. isolated is the local archive.
 * s3 is refused, including when it would name the production bucket.
 */

import { PropsArchiveError } from '@/lib/historical/props-observation-archive';
import { readResearchArtifact, type ResearchPointer } from '@/lib/historical/props-research-archive';
import type { ResearchArtifact, ResearchLine } from '@/lib/historical/props-research';
import type { PropsObjectStore } from '@/lib/historical/props-observation-archive';

export type HistoricalResearchSource = { kind: 'postgres' } | { kind: 'isolated' };

export function resolveHistoricalResearchSource(
  env: { HISTORICAL_PROPS_RESEARCH?: string; COURT_CONTEXT_STORAGE_IT?: string } = {
    HISTORICAL_PROPS_RESEARCH: process.env.HISTORICAL_PROPS_RESEARCH,
    COURT_CONTEXT_STORAGE_IT: process.env.COURT_CONTEXT_STORAGE_IT,
  }
): HistoricalResearchSource {
  const mode = (env.HISTORICAL_PROPS_RESEARCH ?? '').trim().toLowerCase();
  if (mode === '' || mode === 'off' || mode === 'postgres') return { kind: 'postgres' };
  if (mode === 'isolated') {
    if (env.COURT_CONTEXT_STORAGE_IT !== '1') {
      throw new PropsArchiveError('not_covered', 'isolated historical research archive is not enabled');
    }
    return { kind: 'isolated' };
  }
  throw new PropsArchiveError('not_covered', 'historical research archive mode is not enabled');
}

export async function readHistoricalResearch(input: {
  source: HistoricalResearchSource;
  gameId: string;
  archive?: PropsObjectStore;
}): Promise<{ artifact: ResearchArtifact; requests: number; bytes: number; queries: number }> {
  if (input.source.kind === 'postgres') {
    throw new PropsArchiveError('not_covered', 'the postgres research reader is the existing application query');
  }
  if (!input.archive) throw new PropsArchiveError('not_covered', 'isolated research source has no store');
  const read = await readResearchArtifact(input.archive, input.gameId);
  return { ...read, queries: 0 };
}

export function closingRows(artifact: ResearchArtifact): ResearchLine[] {
  return artifact.closing;
}

export function firstSeenRows(artifact: ResearchArtifact): ResearchLine[] {
  return artifact.firstSeen;
}

export type { ResearchPointer };
