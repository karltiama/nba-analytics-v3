import { describe, expect, it, vi } from 'vitest';
import type { PoolClient } from 'pg';
import { entityIdForBdlPlayer } from '@/lib/roster/player-entity-backfill';
import { LOAD_BRIDGES_SQL, LOAD_PROJECTIONS_SQL } from '@/lib/identity/player-identity-store';
import { GAME_STARTERS_DELETE_FOR_GAME_SQL, GAME_STARTERS_UPSERT_SQL } from '@/lib/postgame/writes';
import {
  CATCH_UP_DAYS,
  daysBetween,
  GAME_STARTERS_SOURCE,
  GAMES_MISSING_STARTERS_SQL,
  MAX_GAMES_PER_RUN,
  STARTERS_FRESHNESS_SQL,
  syncGameStarters,
  type LineupsFetch,
} from '../game-starters';

vi.stubGlobal('fetch', () => {
  throw new Error('network forbidden in nightly starters tests');
});

const SEASON = '2026';
const HOME = '1';
const AWAY = '2';

function starterRow(playerId: string, teamId: string, position: string) {
  return {
    starter: true,
    position,
    player: { id: Number(playerId), first_name: 'A', last_name: 'B', team_id: Number(teamId) },
    team: { id: Number(teamId) },
  };
}

function lineup(homeIds: string[], awayIds: string[]) {
  const pos = ['G', 'G', 'F', 'F', 'C'];
  return {
    data: [
      ...homeIds.map((id, i) => starterRow(id, HOME, pos[i]!)),
      ...awayIds.map((id, i) => starterRow(id, AWAY, pos[i]!)),
    ],
  };
}

const ids = (base: number) => Array.from({ length: 5 }, (_, i) => String(base + i));

type Harness = {
  queries: { text: string; params?: unknown[] }[];
  writes: { text: string; params?: unknown[] }[];
  logs: Record<string, unknown>[];
};

function harness(input: {
  games: string[];
  freshness?: { box_date: string | null; starters_date: string | null };
  selectFails?: boolean;
  writeFailsFor?: string;
}) {
  const h: Harness = { queries: [], writes: [], logs: [] };
  const query = (async (text: string, params?: unknown[]) => {
    h.queries.push({ text, params });
    if (text === GAMES_MISSING_STARTERS_SQL) {
      if (input.selectFails) throw new Error('permission denied for table game_starters');
      return { rows: input.games.map((id) => ({ game_id: id, season: SEASON, home_team_id: HOME, away_team_id: AWAY })) };
    }
    if (text === LOAD_BRIDGES_SQL) {
      const pids = (params?.[1] as string[]) ?? [];
      return {
        rows: pids.map((id) => ({ player_entity_id: entityIdForBdlPlayer(id), provider: 'balldontlie', provider_player_id: id })),
      };
    }
    if (text === LOAD_PROJECTIONS_SQL) {
      const entities = (params?.[0] as string[]) ?? [];
      const byEntity = new Map<string, string>();
      for (let n = 100; n < 400; n++) byEntity.set(entityIdForBdlPlayer(String(n)), String(n));
      return { rows: entities.map((e) => ({ player_entity_id: e, analytics_player_id: byEntity.get(e) ?? e })) };
    }
    if (text === STARTERS_FRESHNESS_SQL) {
      return { rows: [input.freshness ?? { box_date: '2026-12-30', starters_date: '2026-12-30' }] };
    }
    throw new Error(`unexpected query: ${text.slice(0, 60)}`);
  }) as Parameters<typeof syncGameStarters>[1]['query'];

  let currentGame: string | null = null;
  const client = {
    query: async (text: string, params?: unknown[]) => {
      h.writes.push({ text, params });
      if (text === GAME_STARTERS_DELETE_FOR_GAME_SQL) currentGame = String(params?.[0]);
      if (text === GAME_STARTERS_UPSERT_SQL && currentGame === input.writeFailsFor) throw new Error('write failed');
      return { rows: [], rowCount: 10 };
    },
    release: () => {},
  } as unknown as PoolClient;

  return { h, deps: { query, connect: async () => client, log: (l: Record<string, unknown>) => h.logs.push(l) } };
}

describe('nightly game starters', () => {
  it('writes a certified 5+5 lineup with the nightly source, in one transaction', async () => {
    const { h, deps } = harness({ games: ['9001'] });
    const fetchLineups: LineupsFetch = async () => ({ httpStatus: 200, payload: lineup(ids(101), ids(201)) });
    const r = await syncGameStarters(SEASON, { ...deps, fetchLineups });

    expect(r).toMatchObject({ candidates: 1, written: 1, notReady: 0, failed: 0, behindDays: 0 });
    expect(h.writes.map((w) => w.text)).toEqual(['begin', GAME_STARTERS_DELETE_FOR_GAME_SQL, GAME_STARTERS_UPSERT_SQL, 'commit']);
    const upsert = h.writes.find((w) => w.text === GAME_STARTERS_UPSERT_SQL)!.params as string[][];
    expect(upsert[0]).toHaveLength(10);
    expect(new Set(upsert[4])).toEqual(new Set([SEASON]));
    expect(new Set(upsert[5])).toEqual(new Set([GAME_STARTERS_SOURCE]));
  });

  it('looks back the catch-up window and caps the games per run', async () => {
    const { h, deps } = harness({ games: [] });
    await syncGameStarters(SEASON, { ...deps, fetchLineups: async () => ({ httpStatus: 200, payload: null }) });
    expect(h.queries[0]).toEqual({ text: GAMES_MISSING_STARTERS_SQL, params: [SEASON, CATCH_UP_DAYS, MAX_GAMES_PER_RUN] });
  });

  it('skips a 4+5 lineup and still writes the next game', async () => {
    const { h, deps } = harness({ games: ['9001', '9002'] });
    const fetchLineups: LineupsFetch = async (gameId) => ({
      httpStatus: 200,
      payload: gameId === '9001' ? lineup(ids(101).slice(0, 4), ids(201)) : lineup(ids(301), ids(201)),
    });
    const r = await syncGameStarters(SEASON, { ...deps, fetchLineups });
    expect(r).toMatchObject({ written: 1, notReady: 1, failed: 0 });
    expect(h.logs.some((l) => l.evt === 'game_starters_not_ready' && l.game_id === '9001')).toBe(true);
    expect(h.writes.filter((w) => w.text === GAME_STARTERS_DELETE_FOR_GAME_SQL).map((w) => w.params?.[0])).toEqual(['9002']);
  });

  it('treats a provider refusal as not ready and writes nothing', async () => {
    const { h, deps } = harness({ games: ['9001'] });
    const r = await syncGameStarters(SEASON, { ...deps, fetchLineups: async () => ({ httpStatus: 403, payload: null }) });
    expect(r).toMatchObject({ written: 0, notReady: 1 });
    expect(h.writes).toHaveLength(0);
  });

  it('rolls back a failed write and carries on', async () => {
    const { h, deps } = harness({ games: ['9001', '9002'], writeFailsFor: '9001' });
    const fetchLineups: LineupsFetch = async (gameId) => ({
      httpStatus: 200,
      payload: lineup(gameId === '9001' ? ids(101) : ids(301), ids(201)),
    });
    const r = await syncGameStarters(SEASON, { ...deps, fetchLineups });
    expect(r).toMatchObject({ written: 1, failed: 1 });
    expect(h.writes.map((w) => w.text)).toContain('rollback');
  });

  it('never throws when the select fails, and makes no provider call', async () => {
    const { deps } = harness({ games: ['9001'], selectFails: true });
    const fetchLineups = vi.fn<LineupsFetch>();
    const r = await syncGameStarters(SEASON, { ...deps, fetchLineups });
    expect(r.written).toBe(0);
    expect(fetchLineups).not.toHaveBeenCalled();
  });

  it('stops calling the provider once out of time', async () => {
    const { deps } = harness({ games: ['9001', '9002', '9003'] });
    const fetchLineups = vi.fn<LineupsFetch>(async () => ({ httpStatus: 200, payload: lineup(ids(101), ids(201)) }));
    let calls = 0;
    await syncGameStarters(SEASON, { ...deps, fetchLineups, outOfTime: () => calls++ >= 1 });
    expect(fetchLineups).toHaveBeenCalledTimes(1);
  });

  it('logs game_starters_behind when starters trail box scores by two days or more', async () => {
    const { h, deps } = harness({ games: [], freshness: { box_date: '2026-12-30', starters_date: '2026-11-04' } });
    const r = await syncGameStarters(SEASON, { ...deps, fetchLineups: async () => ({ httpStatus: 200, payload: null }) });
    expect(r.behindDays).toBe(56);
    expect(h.logs.find((l) => l.evt === 'game_starters_behind')).toMatchObject({ behind_days: 56, starters_date: '2026-11-04' });
  });

  it('stays quiet when starters are one day behind', async () => {
    const { h, deps } = harness({ games: [], freshness: { box_date: '2026-12-30', starters_date: '2026-12-29' } });
    await syncGameStarters(SEASON, { ...deps, fetchLineups: async () => ({ httpStatus: 200, payload: null }) });
    expect(h.logs.some((l) => l.evt === 'game_starters_behind')).toBe(false);
  });

  it('counts calendar days between ET dates', () => {
    expect(daysBetween('2026-12-30', '2026-12-31')).toBe(1);
    expect(daysBetween('2026-02-28', '2026-03-01')).toBe(1);
  });
});
