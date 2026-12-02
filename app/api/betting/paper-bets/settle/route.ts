import { NextRequest, NextResponse } from 'next/server';
import { requireBettingAuth } from '@/lib/auth/require-betting-auth';
import { runPaperSettlement } from '@/lib/betting/paper-settle-runner';
import { withVerifiedDatabaseUser } from '@/lib/db/session-context';
import { historicalPropsSource } from '@/lib/props/s3-closing/source';
import { selectHistoricalPopulation } from '@/lib/historical/props-historical-selection';
import { readResearchArtifact } from '@/lib/historical/props-research-archive';
import { configuredRestorationStore, loadRestorationGame, preservedClosingVerdict, researchClosingVerdict } from '@/lib/historical/props-restoration-product';

/**
 * POST /api/betting/paper-bets/settle
 * Settles the authenticated user's open bets whose games are Final.
 * Cross-user settlement is cron-only (`/api/cron/paper-settle`).
 */
export async function POST(request: NextRequest) {
  const gate = await requireBettingAuth(request);
  if (!gate.ok) return gate.response;

  try {
    const source = historicalPropsSource();
    const restoration = source === 'restoration' || source === 's3_historical' ? configuredRestorationStore() : null;
    const out = await withVerifiedDatabaseUser(gate.auth, () =>
      runPaperSettlement({
        userId: gate.auth.userId,
        ...(restoration
          ? {
              confirmPreservedLine: async (bet) => {
                if (source === 's3_historical') {
                  const population = await selectHistoricalPopulation(restoration, bet.gameId);
                  if (population === 'finalized') {
                    const research = await readResearchArtifact(restoration, bet.gameId);
                    return researchClosingVerdict(research.artifact.closing, bet);
                  }
                  if (population !== 'restoration') return population === 'missing' ? 'missing' as const : 'ambiguous' as const;
                }
                const loaded = await loadRestorationGame(restoration, bet.gameId);
                if (!loaded) return 'missing' as const;
                return preservedClosingVerdict(loaded.artifact, bet);
              },
            }
          : {}),
      })
    );
    return gate.withAuthCookies(
      NextResponse.json({
        ok: true,
        examined: out.examined,
        settled: out.settled,
        skippedNoBoxScore: out.skippedNoBoxScore,
        ...(out.skippedUnreconciled != null ? { skippedUnreconciled: out.skippedUnreconciled, skippedAmbiguous: out.skippedAmbiguous, skippedMissingLine: out.skippedMissingLine } : {}),
        errors: out.errors,
      })
    );
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    const missing =
      message.includes('does not exist') &&
      (message.includes('paper.bets') || message.includes('research.v_player_game_outcomes'));
    console.error('[paper-bets/settle]', error);
    return gate.withAuthCookies(
      NextResponse.json(
        {
          ok: false,
          error: missing
            ? 'Required relation missing. Apply paper_schema.sql and research views in Supabase.'
            : 'Settlement failed',
          message,
        },
        { status: missing ? 503 : 500 }
      )
    );
  }
}
