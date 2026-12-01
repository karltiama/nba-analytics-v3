/**
 * Postgres is the production source. An isolated archive is selected only when
 * HISTORICAL_PROPS_ARCHIVE=isolated and COURT_CONTEXT_STORAGE_IT=1.
 * A value of s3 is refused, including against the production bucket.
 */

import type pg from 'pg';
import {
  type PropsObservationV1,
  type QuickBuildObservationRow,
  PROPS_OBSERVATION_SCHEMA,
  movementFor,
  pullClock,
  quickBuildObservations,
} from '@/lib/historical/props-observation';
import { PropsArchiveError, readPublishedGames, type PropsObjectStore } from '@/lib/historical/props-observation-archive';
import type { PropsExplorerMovement } from '@/lib/betting/props-explorer-movement';

export type HistoricalPropsSource =
  | { kind: 'postgres' }
  | { kind: 'isolated' };

const RELATIONS = new Set(['raw.player_prop_snapshots_v2', 'm9b_synthetic.player_prop_snapshots_v2']);

export function resolveHistoricalPropsSource(
  env: { HISTORICAL_PROPS_ARCHIVE?: string; COURT_CONTEXT_STORAGE_IT?: string } = {
    HISTORICAL_PROPS_ARCHIVE: process.env.HISTORICAL_PROPS_ARCHIVE,
    COURT_CONTEXT_STORAGE_IT: process.env.COURT_CONTEXT_STORAGE_IT,
  }
): HistoricalPropsSource {
  const mode = (env.HISTORICAL_PROPS_ARCHIVE ?? '').trim().toLowerCase();
  if (mode === '' || mode === 'off' || mode === 'postgres') return { kind: 'postgres' };
  if (mode === 'isolated') {
    if (env.COURT_CONTEXT_STORAGE_IT !== '1') {
      throw new PropsArchiveError('not_covered', 'isolated historical props archive is not enabled');
    }
    return { kind: 'isolated' };
  }
  throw new PropsArchiveError('not_covered', 'historical props archive mode is not enabled');
}

function relationOf(relation: string): string {
  if (!RELATIONS.has(relation)) throw new PropsArchiveError('not_covered', 'observation relation is not a known snapshot table');
  return relation;
}

function iso(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  const text = String(value);
  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString();
}

type SnapshotRow = {
  id: string;
  game_id: number;
  player_id: number;
  player_name: string | null;
  team_id: number | null;
  sportsbook: string | null;
  prop_type: string | null;
  market_type: string | null;
  side: string | null;
  line_value: string | null;
  odds_american: number | null;
  odds_decimal: string | null;
  implied_probability: string | null;
  fetched_at: Date | string;
  observed_at: Date | string | null;
  observation_clock: string | null;
  pull_run_id: string | null;
};

export function observationFromSnapshotRow(row: SnapshotRow): PropsObservationV1 {
  const clock = row.observation_clock;
  return {
    schema: PROPS_OBSERVATION_SCHEMA,
    id: row.id,
    gameId: Number(row.game_id),
    playerId: Number(row.player_id),
    playerName: row.player_name,
    teamId: row.team_id == null ? null : Number(row.team_id),
    sportsbook: row.sportsbook,
    propType: row.prop_type,
    marketType: row.market_type,
    side: row.side,
    lineValue: row.line_value,
    oddsAmerican: row.odds_american,
    oddsDecimal: row.odds_decimal,
    impliedProbability: row.implied_probability,
    fetchedAt: iso(row.fetched_at) ?? '',
    observedAt: iso(row.observed_at),
    observationClock: clock === 'RESPONSE_RECEIVED' ? 'RESPONSE_RECEIVED' : null,
    pullRunId: row.pull_run_id,
  };
}

const SNAPSHOT_SQL = (relation: string) => `SELECT id::text AS id, game_id, player_id, player_name, team_id, sportsbook, prop_type,
            market_type, side, line_value::text AS line_value, odds_american,
            odds_decimal::text AS odds_decimal, implied_probability::text AS implied_probability,
            fetched_at, observed_at, observation_clock, pull_run_id::text AS pull_run_id
       FROM ${relation}
      WHERE game_id = ANY($1::int[])
      ORDER BY fetched_at, id`;

export async function readPostgresObservations(
  client: Pick<pg.Client, 'query'>,
  gameIds: number[],
  relation = 'raw.player_prop_snapshots_v2'
): Promise<{ rows: PropsObservationV1[]; queries: number }> {
  const found = await client.query<SnapshotRow>(SNAPSHOT_SQL(relationOf(relation)), [gameIds]);
  return { rows: found.rows.map(observationFromSnapshotRow), queries: 1 };
}

export type MovementKey = {
  gameId: number;
  playerId: number;
  sportsbook: string;
  propType: string;
  side: string | null;
  lineValue: number | null;
  oddsAmerican: number | null;
  oddsDecimal: number | null;
};

export async function readMovement(input: {
  source: HistoricalPropsSource;
  key: MovementKey;
  postgres?: { client: Pick<pg.Client, 'query'>; relation?: string };
  archive?: PropsObjectStore;
}): Promise<{ movement: PropsExplorerMovement | null; queries: number; requests: number; bytes: number }> {
  const loaded = await loadGames(input.source, [input.key.gameId], input.postgres, input.archive);
  return { movement: movementFor(loaded.rows, input.key), queries: loaded.queries, requests: loaded.requests, bytes: loaded.bytes };
}

export async function readQuickBuildPull(input: {
  source: HistoricalPropsSource;
  pullRunId: string;
  gameId: number;
  sportsbook: string;
  propTypes: readonly string[];
  postgres?: { client: Pick<pg.Client, 'query'>; relation?: string };
  archive?: PropsObjectStore;
}): Promise<{
  rows: QuickBuildObservationRow[];
  clock: { snapshotRows: number; responseRows: number };
  queries: number;
  requests: number;
  bytes: number;
}> {
  const loaded = await loadGames(input.source, [input.gameId], input.postgres, input.archive);
  return {
    rows: quickBuildObservations(loaded.rows, input),
    clock: pullClock(loaded.rows, input.pullRunId, input.gameId),
    queries: loaded.queries,
    requests: loaded.requests,
    bytes: loaded.bytes,
  };
}

async function loadGames(
  source: HistoricalPropsSource,
  gameIds: number[],
  postgres: { client: Pick<pg.Client, 'query'>; relation?: string } | undefined,
  archive: PropsObjectStore | undefined
): Promise<{ rows: PropsObservationV1[]; queries: number; requests: number; bytes: number }> {
  if (source.kind === 'postgres') {
    if (!postgres) throw new PropsArchiveError('not_covered', 'postgres source has no client');
    const read = await readPostgresObservations(postgres.client, gameIds, postgres.relation);
    return { rows: read.rows, queries: read.queries, requests: 0, bytes: 0 };
  }
  if (!archive) throw new PropsArchiveError('not_covered', 'isolated archive source has no store');
  const read = await readPublishedGames(archive, gameIds);
  return { rows: read.rows, queries: 0, requests: read.requests, bytes: read.bytes };
}
