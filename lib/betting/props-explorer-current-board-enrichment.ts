/**
 * Optional statistical enrichment for S3 current-board Props Explorer rows.
 *
 * Disabled unless CURRENT_BOARD_MODEL_ENRICHMENT=enabled. Production Supabase
 * egress is over allowance; keep this off until incremental load is authorized.
 *
 * Markets remain S3-sourced. Model inputs are loaded once per unique player on
 * the returned page, then evaluated per threshold/side/price via the existing
 * computePropEvFields path. Stale or non-actionable rows keep research sample /
 * projection context but do not publish opportunity EV / modelProbability.
 */
import { getCalibrationVersion } from '@/lib/betting/ev-calibration';
import { resolveEvTrack, type EvTrack } from '@/lib/betting/ev-selection-policy';
import { computePropEvFields, EMPTY_PROP_EV_FIELDS, type PropEvFields } from '@/lib/betting/player-prop-ev-row';
import { loadInputsForPlayers, MODEL_INPUT_PLAYER_CHUNK } from '@/lib/betting/props-explorer-model-batch';
import type { PropsExplorerRow } from '@/lib/betting/props-explorer-serving';
import { STALE_OBSERVED_LINE_LABEL } from '@/lib/betting/props-market-context';

/** Fixture-derived soft bounds — not a certified production capacity claim. */
export const CURRENT_BOARD_ENRICHMENT_MAX_PLAYERS = 80;
export const CURRENT_BOARD_ENRICHMENT_MAX_EVALS = 200;
export const CURRENT_BOARD_ENRICHMENT_DEADLINE_MS = 2_500;

export type CurrentBoardEnrichmentMetrics = {
  enabled: boolean;
  pageRows: number;
  uniquePlayers: number;
  playersLoaded: number;
  playersCapped: boolean;
  modelEvals: number;
  evalsCapped: boolean;
  deadlineExhausted: boolean;
  elapsedMs: number;
  reuseHits: number;
};

export type CurrentBoardEnrichmentResult = {
  rows: PropsExplorerRow[];
  evSelectedTrack: string;
  calibrationVersion: string | null;
  metrics: CurrentBoardEnrichmentMetrics;
};

export function currentBoardModelEnrichmentEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return (env.CURRENT_BOARD_MODEL_ENRICHMENT ?? '').trim().toLowerCase() === 'enabled';
}

function researchOnlyFields(fields: PropEvFields): PropEvFields {
  return {
    ...fields,
    // Stale / non-actionable prices must not publish opportunity EV.
    modelProbability: null,
    ev: null,
    evTrackA: null,
    evTrackB: null,
    modelProbabilityTrackA: null,
    modelProbabilityTrackB: null,
    evTrackARaw: null,
    evTrackACalibrated: null,
    evTrackAAnchored: null,
    evTrackBRaw: null,
    evTrackBCalibrated: null,
    evTrackBAnchored: null,
  };
}

function isActionableMarket(row: PropsExplorerRow): boolean {
  return row.paperBetAllowed === true && row.lineLabel !== STALE_OBSERVED_LINE_LABEL;
}

/**
 * Enrich page rows only (after pagination) so alternate books/thresholds reuse
 * one player input load. Market identity and prices are unchanged.
 */
export async function enrichCurrentBoardRows(input: {
  rows: PropsExplorerRow[];
  now?: Date;
  track?: EvTrack;
  enabled?: boolean;
  maxPlayers?: number;
  maxEvals?: number;
  deadlineMs?: number;
  loadInputs?: typeof loadInputsForPlayers;
}): Promise<CurrentBoardEnrichmentResult> {
  const enabled = input.enabled ?? currentBoardModelEnrichmentEnabled();
  const started = Date.now();
  const track = input.track ?? resolveEvTrack();
  const maxPlayers = input.maxPlayers ?? CURRENT_BOARD_ENRICHMENT_MAX_PLAYERS;
  const maxEvals = input.maxEvals ?? CURRENT_BOARD_ENRICHMENT_MAX_EVALS;
  const deadlineMs = input.deadlineMs ?? CURRENT_BOARD_ENRICHMENT_DEADLINE_MS;
  const loadInputs = input.loadInputs ?? loadInputsForPlayers;

  const baseMetrics: CurrentBoardEnrichmentMetrics = {
    enabled,
    pageRows: input.rows.length,
    uniquePlayers: 0,
    playersLoaded: 0,
    playersCapped: false,
    modelEvals: 0,
    evalsCapped: false,
    deadlineExhausted: false,
    elapsedMs: 0,
    reuseHits: 0,
  };

  if (!enabled || input.rows.length === 0) {
    return {
      rows: input.rows,
      evSelectedTrack: enabled ? track : 's3',
      calibrationVersion: null,
      metrics: { ...baseMetrics, elapsedMs: Date.now() - started },
    };
  }

  const uniquePlayers = [...new Set(input.rows.map((row) => row.playerId).filter((id) => Number.isFinite(id)))];
  baseMetrics.uniquePlayers = uniquePlayers.length;
  const players = uniquePlayers.slice(0, maxPlayers);
  baseMetrics.playersCapped = uniquePlayers.length > players.length;

  let inputsByPlayer: Awaited<ReturnType<typeof loadInputsForPlayers>>;
  try {
    inputsByPlayer = await loadInputs(players, { chunkSize: MODEL_INPUT_PLAYER_CHUNK });
  } catch {
    return {
      rows: input.rows,
      evSelectedTrack: track,
      calibrationVersion: getCalibrationVersion(),
      metrics: {
        ...baseMetrics,
        playersLoaded: 0,
        deadlineExhausted: false,
        elapsedMs: Date.now() - started,
      },
    };
  }
  baseMetrics.playersLoaded = [...inputsByPlayer.values()].filter((v) => v != null).length;

  const cal = getCalibrationVersion();
  const seenInputs = new Map<number, true>();
  let modelEvals = 0;
  let reuseHits = 0;
  let deadlineExhausted = false;

  const rows = input.rows.map((row) => {
    if (deadlineExhausted || Date.now() - started >= deadlineMs) {
      deadlineExhausted = true;
      return row;
    }
    if (modelEvals >= maxEvals) {
      baseMetrics.evalsCapped = true;
      return row;
    }
    const inputs = inputsByPlayer.get(row.playerId) ?? null;
    if (inputs && seenInputs.has(row.playerId)) reuseHits += 1;
    if (inputs) seenInputs.set(row.playerId, true);

    modelEvals += 1;
    let fields: PropEvFields;
    try {
      fields = computePropEvFields(
        {
          prop_type: row.propType,
          market_type: row.marketType,
          side: row.side,
          line_value: row.lineValue,
          odds_american: row.oddsAmerican,
          odds_decimal: row.oddsDecimal,
        },
        inputs,
        track
      );
    } catch {
      fields = { ...EMPTY_PROP_EV_FIELDS, calibrationVersion: cal };
    }

    if (!isActionableMarket(row)) {
      fields = researchOnlyFields(fields);
    }

    return {
      ...row,
      ...fields,
      evSelectedTrack: track,
      calibrationVersion: cal ?? undefined,
    };
  });

  return {
    rows,
    evSelectedTrack: track,
    calibrationVersion: cal,
    metrics: {
      ...baseMetrics,
      modelEvals,
      reuseHits,
      deadlineExhausted,
      elapsedMs: Date.now() - started,
    },
  };
}
