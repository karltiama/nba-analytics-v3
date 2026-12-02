import { NextRequest, NextResponse } from 'next/server';
import { authorizeCronRequest } from '@/lib/auth/cron-auth';
import { runPaperSettlement } from '@/lib/betting/paper-settle-runner';
import { databaseCredentialMode } from '@/lib/db/credential-mode';
import { withSettlementDatabase } from '@/lib/db/settlement-db';
import { runFeedSettlement } from '@/lib/feed/feed-store';
import { selectHistoricalPopulation } from '@/lib/historical/props-historical-selection';
import { readResearchArtifact } from '@/lib/historical/props-research-archive';
import { configuredRestorationStore, loadRestorationGame, preservedClosingVerdict, researchClosingVerdict } from '@/lib/historical/props-restoration-product';
import { historicalPropsSource } from '@/lib/props/s3-closing/source';
import { readIngestionMode } from '@/lib/runtime/ingestion-mode';

function runtimeMode() {
  const mode = readIngestionMode();
  return {
    dataMode: mode.dataMode || 'unset',
    offseason: mode.offseason,
    cronDryRun: mode.cronDryRun,
    shouldSkipMutations: mode.shouldSkipMutations,
  };
}

/**
 * GET /api/cron/paper-settle
 * Scheduled settlement (Vercel Cron or external curl).
 * Auth: Bearer or ?secret= matching PAPER_SETTLE_CRON_SECRET or CRON_SECRET.
 * In production, a secret must be configured (see lib/auth/cron-auth.ts).
 */
export async function GET(request: NextRequest) {
  const auth = authorizeCronRequest(request, {
    secretEnvKeys: ['PAPER_SETTLE_CRON_SECRET', 'CRON_SECRET'],
  });
  if (!auth.ok) {
    return NextResponse.json({ ok: false, error: auth.error }, { status: auth.status });
  }

  const mode = runtimeMode();
  if (mode.shouldSkipMutations) {
    return NextResponse.json({
      ok: true,
      skipped: true,
      reason: 'Paper settlement skipped by runtime mode flags',
      dataMode: mode.dataMode,
      offseasonMode: mode.offseason,
      cronDryRun: mode.cronDryRun,
    });
  }

  try {
    const source = historicalPropsSource();
    const restoration = source === 'restoration' || source === 's3_historical' ? configuredRestorationStore() : null;
    const settle = () =>
      runPaperSettlement({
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
      });
    const out =
      databaseCredentialMode() === 'restricted' ? await withSettlementDatabase(settle) : await settle();
    let feed: Awaited<ReturnType<typeof runFeedSettlement>> | { error: string };
    try {
      feed = await runFeedSettlement();
    } catch (error: unknown) {
      // Feed is additive: a missing feed schema must not fail paper settlement.
      console.error('[cron/paper-settle] feed settlement failed', error);
      feed = { error: error instanceof Error ? error.message : 'Feed settlement failed' };
    }
    return NextResponse.json({
      ok: true,
      examined: out.examined,
      settled: out.settled,
      skippedNoBoxScore: out.skippedNoBoxScore,
      errors: out.errors,
      feed,
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    const missing =
      message.includes('does not exist') &&
      (message.includes('paper.bets') || message.includes('research.v_player_game_outcomes'));
    console.error('[cron/paper-settle]', error);
    return NextResponse.json(
      {
        ok: false,
        error: missing
          ? 'Required relation missing. Apply paper_schema.sql and research views in Supabase.'
          : 'Settlement failed',
        message,
      },
      { status: missing ? 503 : 500 }
    );
  }
}
