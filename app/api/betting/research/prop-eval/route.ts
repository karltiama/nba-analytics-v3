import { NextRequest, NextResponse } from 'next/server';
import { requireBettingAuth } from '@/lib/auth/require-betting-auth';
import { query, queryOne } from '@/lib/db';
import { historicalPropsSource } from '@/lib/props/s3-closing/source';
import { selectHistoricalPopulation } from '@/lib/historical/props-historical-selection';
import { readResearchArtifact } from '@/lib/historical/props-research-archive';
import { configuredRestorationStore, loadRestorationGame, restorationEvalRows } from '@/lib/historical/props-restoration-product';
import { scorePreservedClosings } from '@/lib/historical/props-restoration-eval';
import { loadRelationalOutcomes } from '@/lib/historical/props-outcome-loader';

const MAX_LIMIT = 500;

type EvalRow = {
  game_id: string;
  player_id: string;
  player_name: string | null;
  game_date: string | null;
  sportsbook: string | null;
  prop_type: string | null;
  side: string | null;
  line_value: string | number | null;
  decision_at: string;
  odds_american: number | null;
  odds_decimal: string | number | null;
  implied_probability: string | number | null;
  game_start_time: string | null;
  stat_actual: string | number | null;
  bet_won: boolean | null;
};

function buildWhere(sp: URLSearchParams): { sql: string; params: unknown[] } {
  const conditions: string[] = [];
  const params: unknown[] = [];
  let n = 1;

  const before = sp.get('before')?.trim();
  const after = sp.get('after')?.trim();
  const propType = sp.get('prop_type')?.trim();

  if (before && /^\d{4}-\d{2}-\d{2}$/.test(before)) {
    conditions.push(`game_date < $${n}::date`);
    params.push(before);
    n++;
  }
  if (after && /^\d{4}-\d{2}-\d{2}$/.test(after)) {
    conditions.push(`game_date >= $${n}::date`);
    params.push(after);
    n++;
  }
  if (propType) {
    conditions.push(`lower(prop_type) = lower($${n})`);
    params.push(propType);
    n++;
  }

  const sql = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  return { sql, params };
}

async function relationalPlayerOutcomes(gameId: string) {
  try {
    return await loadRelationalOutcomes({
      gameIds: [gameId],
      query: async (sql, params) => query(sql, [...params]),
    });
  } catch {
    return [];
  }
}

function toNum(v: string | number | null | undefined): number | null {
  if (v == null) return null;
  const x = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(x) ? x : null;
}

/**
 * GET /api/betting/research/prop-eval
 *
 * Read-only rows from research.v_prop_eval_units (closing-line snapshot + outcome).
 * Query: before=YYYY-MM-DD (exclusive), after=YYYY-MM-DD (inclusive), prop_type, limit, offset.
 * Auth required (private betting API).
 */
export async function GET(request: NextRequest) {
  const gate = await requireBettingAuth(request);
  if (!gate.ok) return gate.response;

  try {
    const sp = request.nextUrl.searchParams;
    let limit = parseInt(sp.get('limit') || '100', 10);
    if (Number.isNaN(limit)) limit = 100;
    limit = Math.min(Math.max(1, limit), MAX_LIMIT);
    let offset = parseInt(sp.get('offset') || '0', 10);
    if (Number.isNaN(offset)) offset = 0;
    offset = Math.max(0, offset);
    if (historicalPropsSource() === 'restoration' || historicalPropsSource() === 's3_historical') {
      const gameId = sp.get('game_id')?.trim() ?? '';
      if (!/^[0-9]+$/.test(gameId)) {
        return NextResponse.json({
          error: 'Restoration research is game-scoped.',
          code: 'GAME_REQUIRED',
          rows: [],
          meta: { totalMatching: 0, limit, offset: 0, sampleComplete: false, dateRange: { min: null, max: null } },
        }, { status: 400 });
      }
      const store = configuredRestorationStore();
      if (historicalPropsSource() === 's3_historical') {
        if (!store) {
          return NextResponse.json({ rows: [], meta: { totalMatching: 0, limit, offset, sampleComplete: false, reason: 'unconfigured', dateRange: { min: null, max: null } } });
        }
        const population = await selectHistoricalPopulation(store, gameId);
        if (population === 'finalized') {
          const research = await readResearchArtifact(store, gameId);
          const outcomes = await relationalPlayerOutcomes(gameId);
          const scored = scorePreservedClosings({
            rows: research.artifact.closing.map((row) => ({
              gameId: row.gameId,
              playerId: row.playerId,
              playerName: row.playerName,
              sportsbook: row.sportsbook,
              propType: row.propType,
              side: row.side,
              lineValue: Number(row.lineValue),
              decisionAt: row.at,
              decisionClock: row.clock,
              oddsAmerican: row.oddsAmerican,
              oddsDecimal: row.oddsDecimal == null ? null : Number(row.oddsDecimal),
              impliedProbability: row.impliedProbability == null ? null : Number(row.impliedProbability),
              origin: 'unknown_source_coverage' as const,
            })),
            outcomes,
          });
          const page = scored.rows.slice(offset, offset + limit);
          return NextResponse.json({
            rows: page,
            meta: { totalMatching: scored.rows.length, limit, offset, sampleComplete: scored.sampleComplete, scored: scored.scored, excluded: scored.excluded, source: research.artifact.schema, dateRange: { min: null, max: null } },
          });
        }
        if (population !== 'restoration') {
          return NextResponse.json({ rows: [], meta: { totalMatching: 0, limit, offset, sampleComplete: false, reason: population, dateRange: { min: null, max: null } } });
        }
      }
      const loaded = store ? await loadRestorationGame(store, gameId) : null;
      const outcomes = loaded ? await relationalPlayerOutcomes(gameId) : [];
      const evaluated = loaded ? restorationEvalRows(loaded.artifact, sp.get('prop_type')?.trim() || null, outcomes) : null;
      const page = evaluated?.rows.slice(offset, offset + limit) ?? [];
      return NextResponse.json({
        rows: page.map((row) => ({
          gameId: row.gameId,
          playerId: row.playerId,
          playerName: row.playerName,
          gameDate: null,
          sportsbook: row.sportsbook,
          propType: row.propType,
          side: row.side,
          lineValue: row.lineValue,
          decisionAt: row.decisionAt,
          decisionClock: row.decisionClock,
          oddsAmerican: row.oddsAmerican,
          oddsDecimal: row.oddsDecimal,
          impliedProbability: row.impliedProbability,
          pregame: { close: { oddsAmerican: row.oddsAmerican, oddsDecimal: row.oddsDecimal, impliedProbability: row.impliedProbability } },
          gameStartTime: null,
          statActual: row.statActual,
          betWon: row.betWon,
          origin: row.origin,
          decisionValid: row.decisionValid,
          observationCoverage: row.observationCoverage,
          timingEligible: row.timingEligible,
          outcomeAvailable: row.outcomeAvailable,
          exclusion: row.exclusion,
        })),
        meta: {
          totalMatching: evaluated?.rows.length ?? 0,
          limit,
          offset,
          sampleComplete: evaluated?.sampleComplete ?? false,
          scored: evaluated?.scored ?? 0,
          excluded: evaluated?.excluded ?? [],
          ambiguousDecisionClocks: evaluated?.ambiguousDecisionClocks ?? 0,
          sourceCoverage: 'unavailable',
          dateRange: { min: null, max: null },
        },
      });
    }
    const includeMeta = sp.get('include_meta') === '1';
    const { sql: whereSql, params: whereParams } = buildWhere(sp);

    let totalMatching: number | null = null;
    let rangeRow: { mn: string | null; mx: string | null } | null = null;
    if (includeMeta) {
      const countRow = await queryOne<{ c: string }>(
        `SELECT count(*)::text AS c FROM research.v_prop_eval_units ${whereSql}`,
        whereParams
      );
      totalMatching = parseInt(countRow?.c ?? '0', 10) || 0;
      rangeRow = await queryOne<{ mn: string | null; mx: string | null }>(
        `SELECT min(game_date)::text AS mn, max(game_date)::text AS mx FROM research.v_prop_eval_units ${whereSql}`,
        whereParams
      );
    }

    const limitIdx = whereParams.length + 1;
    const offsetIdx = whereParams.length + 2;
    const rows = await query<EvalRow>(
      `SELECT
         v.game_id,
         v.player_id,
         COALESCE(v.player_name, p.full_name) AS player_name,
         v.game_date::text AS game_date,
         v.sportsbook,
         v.prop_type,
         v.side,
         v.line_value,
         v.decision_at,
         v.odds_american,
         v.odds_decimal,
         v.implied_probability,
         v.game_start_time,
         v.stat_actual,
         v.bet_won
       FROM research.v_prop_eval_units v
       LEFT JOIN analytics.players p ON p.player_id::text = v.player_id::text
       ${whereSql}
       ORDER BY v.game_date DESC NULLS LAST, v.decision_at DESC
       LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
      [...whereParams, limit, offset]
    );

    const mapped = rows.map((r) => ({
      gameId: r.game_id,
      playerId: r.player_id,
      playerName: r.player_name,
      gameDate: r.game_date,
      sportsbook: r.sportsbook,
      propType: r.prop_type,
      side: r.side,
      lineValue: toNum(r.line_value as number | string | null),
      decisionAt: r.decision_at,
      oddsAmerican: r.odds_american,
      oddsDecimal: toNum(r.odds_decimal as number | string | null),
      impliedProbability: toNum(r.implied_probability as number | string | null),
      pregame: {
        close: {
          oddsAmerican: r.odds_american,
          oddsDecimal: toNum(r.odds_decimal as number | string | null),
          impliedProbability: toNum(r.implied_probability as number | string | null),
        },
      },
      gameStartTime: r.game_start_time,
      statActual: toNum(r.stat_actual as number | string | null),
      betWon: r.bet_won,
    }));

    return NextResponse.json({
      rows: mapped,
      meta: {
        totalMatching: totalMatching ?? rows.length,
        limit,
        offset,
        dateRange:
          rangeRow?.mn && rangeRow?.mx
            ? { min: rangeRow.mn, max: rangeRow.mx }
            : { min: null as string | null, max: null as string | null },
      },
    });
  } catch (error: unknown) {
    console.error('[research/prop-eval]', error);
    const message = error instanceof Error ? error.message : 'Unknown error';
    const isMissingRelation = message.includes('does not exist') || message.includes('research.v_prop_eval_units');
    return NextResponse.json(
      {
        error: isMissingRelation
          ? 'Research views not installed. Apply db/schemas/research_*.sql in Supabase.'
          : 'Query failed',
        message,
        rows: [],
        meta: { totalMatching: 0, limit: 0, offset: 0, dateRange: { min: null, max: null } },
      },
      { status: isMissingRelation ? 503 : 500 }
    );
  }
}
