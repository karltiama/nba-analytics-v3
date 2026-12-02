import { SQSClient, SendMessageBatchCommand } from '@aws-sdk/client-sqs';
import type { Context } from 'aws-lambda';
import { getLambdaEnv, getRuntimeMode } from './src/env';
import { getDbPool } from './src/db';
import { getGameTargets, getTodayET, parsePropUniverse, type PropUniverse } from './src/game-discovery';
import { propsRequestBudget } from './src/acquisition-budget';
import { resolveWaveMaxGames, selectGameWave } from './src/wave-cap';
import {
  CONTROLLER_DEDUPE_WINDOW_SECONDS,
  claimGameRunsForWave,
  completePullRun,
  markGameRunsEnqueueFailed,
} from './src/bulk-writers';
import { emitCoverageMetric } from './src/metrics';
import { controllerCoverageMetric, logMarketOutcome } from './src/market-outcome';
import type { WorkerMessage } from './src/types';
import { admitPropsControllerInvocation, measurePropsCluster, type PropsStorageDecision } from './storage-gate';

interface ControllerEvent {
  date?: string;
  universe?: string;
  gameId?: unknown;
}

const sqs = new SQSClient({});
const queueUrl = process.env.PLAYER_PROPS_QUEUE_URL;
if (!queueUrl) throw new Error('Missing PLAYER_PROPS_QUEUE_URL');

function emitControllerCoverage(eligibleGames: number, queuedGames: number, dedupedGames: number): void {
  const metric = controllerCoverageMetric({ eligibleGames, queuedGames, dedupedGames });
  if (!metric) return;
  emitCoverageMetric('NBA/PlayerProps', { Component: 'Controller' }, metric);
}

function toBatches<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function skip(reason: string, extra: Record<string, unknown> = {}) {
  logMarketOutcome({ outcome: 'NO_REQUEST', reason, universe: (extra.universe as string) ?? null });
  return {
    statusCode: 200,
    body: JSON.stringify({
      success: true,
      skipped: true,
      outcome: 'NO_REQUEST',
      reason,
      queuedGames: 0,
      ...extra,
    }),
  };
}

export const handler = async (
  event: ControllerEvent,
  context?: Pick<Context, 'awsRequestId'>,
  deps?: { admit?: typeof admitPropsControllerInvocation }
) => {
  const mode = getRuntimeMode();
  if (mode.shouldSkipMutations) {
    console.log(
      `[offseason] Skipping player-props controller (DATA_MODE=${mode.dataMode}, OFFSEASON_MODE=${mode.offseason ? '1' : '0'}, CRON_DRY_RUN=${mode.cronDryRun ? '1' : '0'}).`
    );
    return skip('runtime_skip', {
      dataMode: mode.dataMode,
      offseasonMode: mode.offseason,
      cronDryRun: mode.cronDryRun,
    });
  }

  const universe: PropUniverse | null = parsePropUniverse(event.universe);
  if (!universe) {
    return skip('invalid_universe', { universe: event.universe ?? null });
  }

  let maxGames: number;
  try {
    maxGames = resolveWaveMaxGames(process.env.PLAYER_PROPS_WAVE_MAX_GAMES);
  } catch (error: unknown) {
    emitCoverageMetric('NBA/PlayerProps', { Component: 'Controller' }, { GamesQueued: 0 });
    return skip('wave_config', {
      universe,
      message: error instanceof Error ? error.message : 'invalid wave cap',
    });
  }

  const env = getLambdaEnv();
  const pool = getDbPool(env.dbUrl);
  const date = event.date || getTodayET();
  const targets = await getGameTargets({ pool, universe, date });
  const picked = selectGameWave(targets, event.gameId, maxGames);
  if (!picked.ok) {
    return skip(picked.reason, { universe, date, eligibleGames: targets.length });
  }
  if (picked.games.length === 0) {
    return skip('no_eligible_games', { universe, date, eligibleGames: 0 });
  }
  if (picked.deferred.length > 0) {
    console.log(
      JSON.stringify({
        event: 'player_props_wave_deferred',
        universe,
        date,
        deferredGameIds: picked.deferred.map((game) => game.gameId),
        maxGames,
      })
    );
  }

  const admit = deps?.admit ?? admitPropsControllerInvocation;
  const admitted: PropsStorageDecision = await admit({
    env: process.env,
    now: new Date().toISOString(),
    invocationId: context?.awsRequestId ?? '',
    measureCluster: () => measurePropsCluster(pool),
  });
  if (admitted.mode !== 'current_only') {
    return skip(admitted.reason, { universe, date, eligibleGames: targets.length, boundBytes: admitted.boundBytes });
  }

  try {
    const claim = await claimGameRunsForWave(pool, universe, picked.games);
    if (claim.skipped.length > 0) {
      console.log(
        JSON.stringify({
          event: 'player_props_controller_dedupe',
          universe,
          skippedGameIds: claim.skipped.map((t) => t.gameId),
          windowSeconds: CONTROLLER_DEDUPE_WINDOW_SECONDS,
        })
      );
    }
    if (claim.pullRunId == null) {
      return skip('already_claimed', { universe, date, skippedGames: claim.skipped.length });
    }
    const pullRunId = claim.pullRunId;

    try {
      const messages: WorkerMessage[] = claim.claimed.map((t) => ({
        runId: pullRunId,
        gameId: t.gameId,
        bdlGameId: t.bdlGameId,
        date,
        universe,
      }));

      const failedGameIds: string[] = [];
      for (const batch of toBatches(messages, 10)) {
        try {
          const res = await sqs.send(
            new SendMessageBatchCommand({
              QueueUrl: queueUrl,
              Entries: batch.map((msg, idx) => ({
                Id: `${msg.gameId}-${idx}`,
                MessageBody: JSON.stringify(msg),
              })),
            })
          );
          for (const failed of res.Failed ?? []) {
            const idx = Number(String(failed.Id ?? '').split('-').pop());
            const msg = batch[idx];
            if (msg) failedGameIds.push(msg.gameId);
          }
        } catch {
          failedGameIds.push(...batch.map((m) => m.gameId));
        }
      }
      if (failedGameIds.length > 0) {
        await markGameRunsEnqueueFailed(pool, pullRunId, failedGameIds);
        emitControllerCoverage(targets.length, messages.length - failedGameIds.length, claim.skipped.length);
        throw new Error(`SQS enqueue failed for ${failedGameIds.length} game(s): ${failedGameIds.join(',')}`);
      }

      emitControllerCoverage(targets.length, messages.length, claim.skipped.length);
      console.log(
        JSON.stringify({
          event: 'player_props_request_budget',
          universe,
          ...propsRequestBudget(messages.length),
        })
      );

      return {
        statusCode: 200,
        body: JSON.stringify({
          success: true,
          pullRunId,
          queuedGames: messages.length,
          dedupedGames: claim.skipped.length,
          date,
          universe,
        }),
      };
    } catch (error: unknown) {
      await completePullRun(
        pool,
        pullRunId,
        'error',
        0,
        0,
        { date, games: targets.length, universe },
        error instanceof Error ? error.message : 'Unknown error'
      );
      throw error;
    }
  } finally {
    await admitted.settle();
  }
};
