import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_CREDENTIAL_MODE ??= 'legacy';
  process.env.SUPABASE_DB_URL ??= 'postgres://invalid:invalid@127.0.0.1:1/none';
});

vi.mock('@/lib/betting/ev-calibration', () => ({
  getCalibrationVersion: () => 'test-cal',
  calibrateProbability: (p: number) => p,
}));

import {
  CURRENT_BOARD_ENRICHMENT_MAX_EVALS,
  CURRENT_BOARD_ENRICHMENT_MAX_PLAYERS,
  currentBoardModelEnrichmentEnabled,
  enrichCurrentBoardRows,
} from '@/lib/betting/props-explorer-current-board-enrichment';
import { STALE_OBSERVED_LINE_LABEL, LATEST_OBSERVED_LINE_LABEL } from '@/lib/betting/props-market-context';
import type { PlayerPropModelInputs } from '@/lib/betting/player-prop-inputs';
import type { PropsExplorerRow } from '@/lib/betting/props-explorer-serving';

function inputs(partial?: Partial<PlayerPropModelInputs>): PlayerPropModelInputs {
  const baseStats = { pts: 28.8, reb: 13.8, ast: 5, threes: 0.4, pra: 47.6, pa: 33.8, pr: 42.6, ra: 18.8 };
  return {
    last10: { ...baseStats, pts: 29.4 },
    season: { ...baseStats, pts: 30 },
    ext: {
      last5: baseStats,
      std10: { pts: 5, reb: 3, ast: 2, threes: 0.5, pra: 6, pa: 5, pr: 5, ra: 3 },
    },
    meta: {
      signalsByStat: {
        pts: { sampleGamesUsed: 10, minutesCv: 0.1, minutesStabilityScore: 0.9, statCoeffVar: 0.2 },
        reb: { sampleGamesUsed: 10, minutesCv: 0.1, minutesStabilityScore: 0.9, statCoeffVar: 0.2 },
        ast: { sampleGamesUsed: 10, minutesCv: 0.1, minutesStabilityScore: 0.9, statCoeffVar: 0.2 },
        threes: { sampleGamesUsed: 10, minutesCv: 0.1, minutesStabilityScore: 0.9, statCoeffVar: 0.2 },
        pra: { sampleGamesUsed: 10, minutesCv: 0.1, minutesStabilityScore: 0.9, statCoeffVar: 0.2 },
        pa: { sampleGamesUsed: 10, minutesCv: 0.1, minutesStabilityScore: 0.9, statCoeffVar: 0.2 },
        pr: { sampleGamesUsed: 10, minutesCv: 0.1, minutesStabilityScore: 0.9, statCoeffVar: 0.2 },
        ra: { sampleGamesUsed: 10, minutesCv: 0.1, minutesStabilityScore: 0.9, statCoeffVar: 0.2 },
      },
    },
    seasonKey: '2026',
    sampleGamesUsed: 10,
    seasonGamesPlayed: 20,
    l10GameIds: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'],
    latestInputGameStartTime: '2026-12-02T00:00:00.000Z',
    ...partial,
  };
}

function row(partial: Partial<PropsExplorerRow> & Pick<PropsExplorerRow, 'playerId' | 'propType' | 'side' | 'lineValue'>): PropsExplorerRow {
  return {
    gameId: '21718245',
    playerName: 'Giannis Antetokounmpo',
    sportsbook: 'draftkings',
    marketType: 'over_under',
    oddsAmerican: -110,
    oddsDecimal: 1.909,
    impliedProbability: 0.5238,
    fairProbability: 0.5,
    bestPrice: null,
    arb: null,
    movement: null,
    snapshotAt: '2026-12-02T16:02:51.235Z',
    marketContext: 'live',
    lineLabel: LATEST_OBSERVED_LINE_LABEL,
    paperBetAllowed: true,
    sourceTable: 's3.player_prop_current',
    nbaPlayerId: null,
    awayTeamAbbr: 'WAS',
    homeTeamAbbr: 'MIA',
    modelProbability: null,
    ev: null,
    projection: null,
    confidenceTier: null,
    evTrackA: null,
    evTrackB: null,
    ...partial,
  };
}

describe('current board model enrichment gate', () => {
  it('stays off unless CURRENT_BOARD_MODEL_ENRICHMENT=enabled', () => {
    expect(currentBoardModelEnrichmentEnabled({} as unknown as NodeJS.ProcessEnv)).toBe(false);
    expect(
      currentBoardModelEnrichmentEnabled({ CURRENT_BOARD_MODEL_ENRICHMENT: '1' } as unknown as NodeJS.ProcessEnv)
    ).toBe(false);
    expect(
      currentBoardModelEnrichmentEnabled({
        CURRENT_BOARD_MODEL_ENRICHMENT: 'enabled',
      } as unknown as NodeJS.ProcessEnv)
    ).toBe(true);
  });
});

describe('enrichCurrentBoardRows', () => {
  it('leaves rows untouched when enrichment is disabled', async () => {
    const page = [row({ playerId: 15, propType: 'points', side: 'over', lineValue: 29.5 })];
    const loadInputs = vi.fn();
    const out = await enrichCurrentBoardRows({ rows: page, enabled: false, loadInputs });
    expect(loadInputs).not.toHaveBeenCalled();
    expect(out.rows[0]?.modelProbability).toBeNull();
    expect(out.evSelectedTrack).toBe('s3');
    expect(out.metrics.enabled).toBe(false);
  });

  it('dedupes model-input loads across sportsbooks and alternate thresholds', async () => {
    const page = [
      row({ playerId: 15, propType: 'points', side: 'over', lineValue: 29.5, sportsbook: 'draftkings' }),
      row({ playerId: 15, propType: 'points', side: 'under', lineValue: 29.5, sportsbook: 'draftkings' }),
      row({ playerId: 15, propType: 'points', side: 'over', lineValue: 28.5, sportsbook: 'fanduel', oddsAmerican: -105 }),
      row({ playerId: 15, propType: 'points', side: 'over', lineValue: 29.5, sportsbook: 'fanduel' }),
    ];
    let loads = 0;
    const loadInputs = vi.fn(async (ids: readonly number[]) => {
      loads += 1;
      expect(ids).toEqual([15]);
      return new Map([[15, inputs()]]);
    });
    const out = await enrichCurrentBoardRows({
      rows: page,
      enabled: true,
      track: 'baseline',
      loadInputs,
    });
    expect(loads).toBe(1);
    expect(out.metrics.uniquePlayers).toBe(1);
    expect(out.metrics.modelEvals).toBe(4);
    expect(out.metrics.reuseHits).toBeGreaterThanOrEqual(3);
    expect(out.rows.every((r) => r.playerId === 15)).toBe(true);
    expect(out.rows[0]?.lineValue).toBe(29.5);
    expect(out.rows[2]?.lineValue).toBe(28.5);
    expect(out.rows[0]?.projection).not.toBeNull();
    expect(out.rows[0]?.sampleGamesUsed).toBe(10);
    expect(out.rows[0]?.modelProbability).not.toBeNull();
    expect(out.rows[0]?.ev).not.toBeNull();
    // Different thresholds evaluate separately
    expect(out.rows[0]?.modelProbability).not.toEqual(out.rows[2]?.modelProbability);
  });

  it('nulls opportunity EV on stale rows while keeping research sample/projection', async () => {
    const page = [
      row({
        playerId: 15,
        propType: 'points',
        side: 'over',
        lineValue: 29.5,
        lineLabel: STALE_OBSERVED_LINE_LABEL,
        paperBetAllowed: false,
      }),
    ];
    const out = await enrichCurrentBoardRows({
      rows: page,
      enabled: true,
      track: 'baseline',
      loadInputs: async () => new Map([[15, inputs()]]),
    });
    expect(out.rows[0]?.paperBetAllowed).toBe(false);
    expect(out.rows[0]?.lineLabel).toBe(STALE_OBSERVED_LINE_LABEL);
    expect(out.rows[0]?.sampleGamesUsed).toBe(10);
    expect(out.rows[0]?.projection).not.toBeNull();
    expect(out.rows[0]?.modelProbability).toBeNull();
    expect(out.rows[0]?.ev).toBeNull();
  });

  it('keeps market rows when player inputs are missing', async () => {
    const page = [row({ playerId: 99, propType: 'points', side: 'over', lineValue: 20.5 })];
    const out = await enrichCurrentBoardRows({
      rows: page,
      enabled: true,
      loadInputs: async () => new Map([[99, null]]),
    });
    expect(out.rows[0]?.oddsAmerican).toBe(-110);
    expect(out.rows[0]?.modelProbability).toBeNull();
    expect(out.rows[0]?.projection).toBeNull();
  });

  it('does not invent fields for unsupported prop types', async () => {
    const page = [row({ playerId: 15, propType: 'steals', side: 'over', lineValue: 1.5 })];
    const out = await enrichCurrentBoardRows({
      rows: page,
      enabled: true,
      loadInputs: async () => new Map([[15, inputs()]]),
    });
    expect(out.rows[0]?.modelProbability).toBeNull();
    expect(out.rows[0]?.ev).toBeNull();
  });

  it('preserves boards when the batch loader throws', async () => {
    const page = [row({ playerId: 15, propType: 'points', side: 'over', lineValue: 29.5 })];
    const out = await enrichCurrentBoardRows({
      rows: page,
      enabled: true,
      loadInputs: async () => {
        throw new Error('db down');
      },
    });
    expect(out.rows[0]?.oddsAmerican).toBe(-110);
    expect(out.rows[0]?.modelProbability).toBeNull();
    expect(out.metrics.playersLoaded).toBe(0);
  });

  it('caps unique players and records the bound', async () => {
    const page = Array.from({ length: 5 }, (_, i) =>
      row({ playerId: i + 1, propType: 'points', side: 'over', lineValue: 20.5 })
    );
    const seen: number[] = [];
    const out = await enrichCurrentBoardRows({
      rows: page,
      enabled: true,
      maxPlayers: 2,
      loadInputs: async (ids) => {
        seen.push(...ids);
        return new Map(ids.map((id) => [id, inputs()] as const));
      },
    });
    expect(seen).toEqual([1, 2]);
    expect(out.metrics.playersCapped).toBe(true);
    expect(out.metrics.uniquePlayers).toBe(5);
    expect(CURRENT_BOARD_ENRICHMENT_MAX_PLAYERS).toBeGreaterThan(0);
    expect(CURRENT_BOARD_ENRICHMENT_MAX_EVALS).toBeGreaterThan(0);
  });

  it('stops evaluating after the eval cap without dropping market rows', async () => {
    const page = Array.from({ length: 4 }, (_, i) =>
      row({ playerId: 15, propType: 'points', side: 'over', lineValue: 20.5 + i })
    );
    const out = await enrichCurrentBoardRows({
      rows: page,
      enabled: true,
      maxEvals: 2,
      loadInputs: async () => new Map([[15, inputs()]]),
    });
    expect(out.metrics.evalsCapped).toBe(true);
    expect(out.metrics.modelEvals).toBe(2);
    expect(out.rows).toHaveLength(4);
    expect(out.rows.filter((r) => r.projection != null).length).toBe(2);
  });

  it('reports fixture workload vs a naive per-row load', async () => {
    const page = [
      row({ playerId: 15, propType: 'points', side: 'over', lineValue: 29.5, sportsbook: 'draftkings' }),
      row({ playerId: 15, propType: 'points', side: 'under', lineValue: 29.5, sportsbook: 'draftkings' }),
      row({ playerId: 15, propType: 'points', side: 'over', lineValue: 29.5, sportsbook: 'fanduel' }),
      row({ playerId: 22, propType: 'points', side: 'over', lineValue: 22.5, sportsbook: 'draftkings' }),
      row({ playerId: 22, propType: 'rebounds', side: 'over', lineValue: 8.5, sportsbook: 'betmgm' }),
    ];
    let batchedLoads = 0;
    await enrichCurrentBoardRows({
      rows: page,
      enabled: true,
      track: 'baseline',
      loadInputs: async (ids) => {
        batchedLoads += ids.length;
        return new Map(ids.map((id) => [id, inputs()] as const));
      },
    });
    const naiveLoads = page.length; // one load per market row
    expect(batchedLoads).toBe(2);
    expect(batchedLoads).toBeLessThan(naiveLoads);
    expect(naiveLoads).toBe(5);
  });
});
