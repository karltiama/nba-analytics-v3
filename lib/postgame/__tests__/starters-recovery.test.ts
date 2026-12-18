import { describe, expect, it, vi } from 'vitest';
import { InMemoryAcqArchiveStore, type AcqArchiveStore } from '@/lib/acquisition/archive';
import { captureFetch } from '@/lib/acquisition/capture';
import { buildPlayerIdentityIndex } from '@/lib/identity/player-identity-resolve';
import { entityIdForBdlPlayer } from '@/lib/roster/player-entity-backfill';
import { MemoryStorageReservationStore, type AdmissionMeasurement } from '@/lib/ops/storage-admission';
import { GAME_STARTERS_INSERT_ONLY_SQL } from '../writes';
import {
  STARTERS_RECOVERY_MAX_GAMES,
  STARTERS_RECOVERY_WORST_BYTES_PER_GAME,
  startersRecoveryPhysicalBound,
} from '../starters-recovery-bounds';
import {
  buildStartersRecoveryPlan,
  evaluateWriterIdentity,
  loadGameIdManifest,
  parseStartersRecoveryArgv,
  restoreStarterRowsFromArchive,
  runStartersRecovery,
  startersRecoveryAuthorization,
  StartersRecoveryCommitUncertainError,
  StartersRecoveryConnectionLostError,
  STARTERS_RECOVERY_MEASUREMENT_SOURCE,
  StartersRecoveryPlanError,
  validateManifestIds,
  verifyRecoveredGame,
  type AcquiredLineups,
  type StartersRecoveryGame,
  type StartersRecoveryPlan,
  type StartersRecoveryPorts,
  type StartersRecoverySql,
  type WriterIdentityRow,
} from '../starters-recovery';

vi.stubGlobal('fetch', () => {
  throw new Error('network forbidden in starters-recovery unit tests');
});

const HOME = '1';
const AWAY = '2';
const NOW = new Date('2026-12-04T15:00:00.000Z');
const HOME_IDS = ['101', '102', '103', '104', '105'];
const AWAY_IDS = ['201', '202', '203', '204', '205'];
const BUCKET = 'unit-bucket';

function game(gameId: string, etDate = '2026-11-05'): StartersRecoveryGame {
  return { gameId, season: '2026', homeTeamId: HOME, awayTeamId: AWAY, startTime: `${etDate}T23:00:00+00`, status: 'Final', etDate };
}

function servingIndex(playerIds: string[]) {
  return buildPlayerIdentityIndex({
    bridges: playerIds.map((id) => ({ playerEntityId: entityIdForBdlPlayer(id), provider: 'balldontlie' as const, providerPlayerId: id })),
    projections: playerIds.map((id) => ({ playerEntityId: entityIdForBdlPlayer(id), analyticsPlayerId: id })),
  });
}

function row(gameId: string, playerId: string, teamId: string, position: string, starter = true) {
  return { id: Number(`9${playerId}`), game_id: Number(gameId), starter, position, player: { id: Number(playerId), team_id: 99 }, team: { id: Number(teamId) } };
}

type LineupRow = ReturnType<typeof row> | (Omit<ReturnType<typeof row>, 'game_id'> & { game_id: number | undefined });

function lineup(gameId: string, home = HOME_IDS, away = AWAY_IDS, extra: LineupRow[] = []): { data: LineupRow[]; meta: { per_page: number } } {
  const pos = ['G', 'G', 'F', 'F', 'C'];
  return {
    data: [
      ...home.map((id, i) => row(gameId, id, HOME, pos[i] ?? 'F')),
      ...away.map((id, i) => row(gameId, id, AWAY, pos[i] ?? 'F')),
      row(gameId, '301', HOME, '', false),
      ...extra,
    ],
    meta: { per_page: 100 },
  };
}

function measurement(over: Partial<AdmissionMeasurement> = {}): AdmissionMeasurement {
  return {
    clusterBytes: 400_000_000,
    measuredAt: '2026-12-04T14:59:00.000Z',
    databaseObservedAt: '2026-12-04T14:59:00.000Z',
    source: STARTERS_RECOVERY_MEASUREMENT_SOURCE,
    valid: true,
    complete: true,
    ...over,
  };
}

const RESTRICTED: WriterIdentityRow = {
  currentUser: 'court_context_ingestion',
  sessionUser: 'court_context_ingestion',
  isSuper: false,
  bypassRls: false,
  canCreate: false,
  canSelect: true,
  canInsert: true,
  canUpdate: false,
  canDelete: false,
  canTruncate: false,
  canReadGames: true,
  canReadPlayers: true,
  canReadProviderIds: true,
  hasMemberships: false,
};

type Harness = {
  sql: StartersRecoverySql;
  inserted: string[][];
  existing: Map<string, number>;
  log: string[];
};

function memorySql(input: {
  games: StartersRecoveryGame[];
  existing?: Map<string, number>;
  identity?: Partial<WriterIdentityRow>;
  insertFail?: boolean;
  /** Rows another writer commits between preflight and our transaction. */
  concurrent?: Map<string, number>;
  /** 'stored': COMMIT lands then errors. 'lost': COMMIT errors and nothing lands. 'dead': COMMIT and every later read fail. */
  commitFails?: 'stored' | 'lost' | 'dead';
  rollbackFails?: boolean;
}): Harness {
  const existing = input.existing ?? new Map<string, number>();
  const inserted: string[][] = [];
  const log: string[] = [];
  let inTx = false;
  let dead = false;
  let pending: { id: string; n: number } | null = null;
  const sql: StartersRecoverySql = {
    query: async (text, params) => {
      if (dead) throw new Error('Connection terminated unexpectedly');
      if (text.includes('count(*)::int as n') && !text.includes('group by game_id')) {
        return { rows: [{ n: existing.get(String(params?.[0])) ?? 0 }] as never[], rowCount: 1 };
      }
      if (text.includes('from pg_roles')) return { rows: [{ ...RESTRICTED, ...input.identity }] as never[], rowCount: 1 };
      if (text.includes('from analytics.games')) {
        const ids = params?.find((p) => Array.isArray(p)) as string[] | undefined;
        const rows = ids ? input.games.filter((g) => ids.includes(g.gameId)) : input.games;
        return { rows: rows as never[], rowCount: rows.length };
      }
      if (text.includes('group by game_id')) {
        const ids = params?.[1] as string[];
        const rows = ids.filter((id) => (existing.get(id) ?? 0) > 0).map((id) => ({ game_id: id, n: existing.get(id)! }));
        return { rows: rows as never[], rowCount: rows.length };
      }
      throw new Error(`unexpected read SQL: ${text.slice(0, 60)}`);
    },
    writeQuery: async (text, params) => {
      if (!inTx) throw new Error('write transaction is not open');
      if (text.includes('pg_advisory_xact_lock')) {
        log.push(`lock:${params?.[0]}`);
        return { rows: [], rowCount: 1 };
      }
      if (text.includes('count(*)::int as n')) {
        const id = String(params?.[0]);
        const n = input.concurrent?.get(id) ?? existing.get(id) ?? 0;
        return { rows: [{ n }] as never[], rowCount: 1 };
      }
      if (text.includes('insert into analytics.game_starters')) {
        if (input.insertFail) throw new Error('permission denied for table game_starters');
        const ids = params?.[0] as string[];
        inserted.push(params?.[2] as string[]);
        pending = { id: ids[0]!, n: ids.length };
        return { rows: [], rowCount: ids.length };
      }
      throw new Error(`unexpected write SQL: ${text.slice(0, 60)}`);
    },
    beginWrite: async () => {
      inTx = true;
      log.push('begin');
    },
    commitWrite: async () => {
      inTx = false;
      log.push('commit');
      const landed = pending;
      pending = null;
      if (input.commitFails === 'lost') throw new Error('could not serialize access');
      if (landed) existing.set(landed.id, landed.n);
      if (input.commitFails === 'stored') throw new Error('Connection reset after COMMIT');
      if (input.commitFails === 'dead') {
        if (landed) existing.delete(landed.id);
        dead = true;
        throw new Error('Connection terminated unexpectedly');
      }
    },
    rollbackWrite: async () => {
      inTx = false;
      pending = null;
      log.push('rollback');
      if (input.rollbackFails) throw new Error('Connection terminated unexpectedly');
    },
  };
  return { sql, inserted, existing, log };
}

async function ok(payload: unknown, gameId: string): Promise<AcquiredLineups> {
  const body = JSON.stringify(payload);
  const capture = await captureFetch({
    url: `https://api.balldontlie.io/nba/v1/lineups?game_ids[]=${gameId}`,
    fetchImpl: async () => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }),
    now: () => NOW,
  });
  return { httpStatus: 200, capture };
}

type Responder = (gameId: string) => Promise<AcquiredLineups> | AcquiredLineups;

function acquireWith(respond: Responder) {
  const calls: string[] = [];
  const acquireLineups: StartersRecoveryPorts['acquireLineups'] = async (gameId, hooks) => {
    hooks.beforeHttpAttempt();
    calls.push(gameId);
    return respond(gameId);
  };
  return { acquireLineups, calls };
}

function ports(over: Partial<StartersRecoveryPorts> & { sql: StartersRecoverySql }): StartersRecoveryPorts {
  return {
    archiveStore: new InMemoryAcqArchiveStore(),
    reservations: new MemoryStorageReservationStore(),
    allowEphemeralReservationsForTests: true,
    measure: async () => measurement(),
    resolveIdentityIndex: async () => servingIndex([...HOME_IDS, ...AWAY_IDS]),
    apiKey: null,
    now: () => NOW,
    ...over,
  };
}

function dryPlan(gameIds: string[], over: Partial<Parameters<typeof buildStartersRecoveryPlan>[0]> = {}): StartersRecoveryPlan {
  return buildStartersRecoveryPlan({ execute: false, acknowledged: false, gameIds, pullRunId: 'run-dry', ...over });
}

/** Execute plan carrying the exact token a dry run of the same selection would print. */
function execPlan(gameIds: string[], selected = gameIds, over: Partial<Parameters<typeof buildStartersRecoveryPlan>[0]> = {}): StartersRecoveryPlan {
  const base = buildStartersRecoveryPlan({ execute: false, acknowledged: false, gameIds, archiveTarget: BUCKET, ...over });
  const token = startersRecoveryAuthorization(base, selected, BUCKET);
  return buildStartersRecoveryPlan({
    execute: true,
    acknowledged: true,
    authorizeToken: token,
    gameIds,
    archiveTarget: BUCKET,
    pullRunId: `run-${gameIds.join('-')}`,
    ...over,
  });
}

describe('starters recovery arguments and plans', () => {
  it('parses strictly and refuses unknown or valueless flags', () => {
    const parsed = parseStartersRecoveryArgv(['--game-id', '18450001', '--max-games', '1', '--max-provider-calls', '1']);
    expect(parsed).toMatchObject({ gameIds: ['18450001'], maxGames: 1, maxProviderCalls: 1, execute: false });
    expect(() => parseStartersRecoveryArgv(['--max-game', '1'])).toThrow(/unknown argument/);
    expect(() => parseStartersRecoveryArgv(['--max-games', '--execute'])).toThrow(/requires a value/);
  });

  it('requires acknowledgement and an exact token to execute', () => {
    expect(() => buildStartersRecoveryPlan({ execute: true, acknowledged: false, gameIds: ['1'], archiveTarget: BUCKET })).toThrow(
      /i-understand-production-write/
    );
    expect(() => buildStartersRecoveryPlan({ execute: true, acknowledged: true, gameIds: ['1'], archiveTarget: BUCKET })).toThrow(/--authorize/);
    expect(() =>
      buildStartersRecoveryPlan({ execute: true, acknowledged: true, authorizeToken: 'nope', gameIds: ['1'], archiveTarget: BUCKET })
    ).toThrow(/16-hex/);
    expect(() =>
      buildStartersRecoveryPlan({ execute: true, acknowledged: true, authorizeToken: '0123456789abcdef', gameIds: ['1'] })
    ).toThrow(/archive bucket/);
  });

  it('refuses unbounded, mixed, inverted and oversized selections before any connection', () => {
    expect(() => buildStartersRecoveryPlan({ execute: false, acknowledged: false })).toThrow(/unbounded/);
    expect(() => buildStartersRecoveryPlan({ execute: false, acknowledged: false, etFrom: '2026-11-05' })).toThrow(/unbounded/);
    expect(() =>
      buildStartersRecoveryPlan({ execute: false, acknowledged: false, gameIds: ['1'], etFrom: '2026-11-05', etTo: '2026-11-06' })
    ).toThrow(/not both/);
    expect(() => buildStartersRecoveryPlan({ execute: false, acknowledged: false, etFrom: '2026-11-07', etTo: '2026-11-05' })).toThrow(
      /on or before/
    );
    expect(() => buildStartersRecoveryPlan({ execute: false, acknowledged: false, etFrom: '2026-11-01', etTo: '2026-12-15' })).toThrow(
      /max is 31/
    );
    expect(() => buildStartersRecoveryPlan({ execute: false, acknowledged: false, etFrom: '2026-02-30', etTo: '2026-03-01' })).toThrow(
      /invalid ET date/
    );
    const ids = Array.from({ length: STARTERS_RECOVERY_MAX_GAMES + 1 }, (_, i) => `g${i}`);
    expect(() => validateManifestIds(ids)).toThrow(/max is 25/);
    expect(() => validateManifestIds(['1', '1'])).toThrow(/duplicate/);
    expect(() => validateManifestIds(['../etc'])).toThrow(/invalid game id/);
    expect(() => dryPlan(['1', '2'], { maxGames: 1 })).toThrow(/--max-games is 1/);
    expect(() => dryPlan(['1'], { maxProviderCalls: 26 })).toThrow(/max-provider-calls/);
    expect(() => dryPlan(['1'], { maxRuntimeSeconds: 1801 })).toThrow(/max-runtime-seconds/);
    expect(dryPlan(['1']).limits.maxRuntimeMs).toBe(900_000);
  });

  it('loads JSON and line manifests', () => {
    expect(loadGameIdManifest(JSON.stringify({ gameIds: ['18450001'] }))).toEqual(['18450001']);
    expect(loadGameIdManifest('# canary\n18450001\n')).toEqual(['18450001']);
    expect(() => loadGameIdManifest('{"gameIds": [{"x":1}]}')).toThrow(/strings or integers/);
  });

  it('binds the token to games, caps and archive target', () => {
    const plan = dryPlan(['1', '2']);
    const a = startersRecoveryAuthorization(plan, ['1', '2'], BUCKET);
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(startersRecoveryAuthorization(plan, ['1', '2'], BUCKET)).toBe(a);
    expect(startersRecoveryAuthorization(plan, ['2', '1'], BUCKET)).not.toBe(a);
    expect(startersRecoveryAuthorization(plan, ['1', '2'], 'other-bucket')).not.toBe(a);
    expect(startersRecoveryAuthorization({ ...plan, limits: { ...plan.limits, maxGames: 2 } }, ['1', '2'], BUCKET)).not.toBe(a);
    expect(startersRecoveryAuthorization({ ...plan, limits: { ...plan.limits, maxRuntimeMs: 60_000 } }, ['1', '2'], BUCKET)).not.toBe(a);
  });

  it('sizes the reservation from the analytical per-game bound', () => {
    expect(STARTERS_RECOVERY_WORST_BYTES_PER_GAME).toBe(16_384);
    // (32,768 fork allowance + n × 16,384) × 2 safety, page-rounded.
    expect(startersRecoveryPhysicalBound(1)).toBe(98_304);
    expect(startersRecoveryPhysicalBound(25)).toBe(884_736);
    expect(() => startersRecoveryPhysicalBound(26)).toThrow();
  });
});

describe('restricted writer identity', () => {
  it('accepts only an insert-only court_context_ingestion session', () => {
    expect(evaluateWriterIdentity(RESTRICTED, true)).toEqual({ ok: true });
    expect(evaluateWriterIdentity({ ...RESTRICTED, currentUser: 'postgres', isSuper: true }, false)).toMatchObject({ ok: false });
    expect(evaluateWriterIdentity({ ...RESTRICTED, currentUser: 'court_context_ingest' }, false)).toMatchObject({ ok: false });
    expect(evaluateWriterIdentity({ ...RESTRICTED, bypassRls: true }, false)).toMatchObject({ ok: false });
    expect(evaluateWriterIdentity({ ...RESTRICTED, canDelete: true }, false)).toMatchObject({ ok: false, reason: /insert-only/ });
    expect(evaluateWriterIdentity({ ...RESTRICTED, canUpdate: true }, false)).toMatchObject({ ok: false });
    expect(evaluateWriterIdentity({ ...RESTRICTED, canInsert: false }, false)).toEqual({ ok: true });
    expect(evaluateWriterIdentity({ ...RESTRICTED, canInsert: false }, true)).toMatchObject({ ok: false, reason: /INSERT/ });
    expect(evaluateWriterIdentity(undefined, false)).toMatchObject({ ok: false });
    expect(evaluateWriterIdentity({ ...RESTRICTED, hasMemberships: true }, false)).toMatchObject({ ok: false, reason: /member of another role/ });
  });

  it('refuses a privileged session before reading any game', async () => {
    const h = memorySql({ games: [game('18450001')], identity: { currentUser: 'postgres', isSuper: true } });
    const acq = acquireWith((id) => ok(lineup(id), id));
    await expect(runStartersRecovery(dryPlan(['18450001']), ports({ sql: h.sql, acquireLineups: acq.acquireLineups }))).rejects.toThrow(
      /recovery runs only as court_context_ingestion/
    );
    expect(acq.calls).toHaveLength(0);
  });
});

describe('starters recovery dry run', () => {
  it('is plan-only: no provider call, no archive write, no reservation, no database write', async () => {
    const h = memorySql({ games: [game('18450001'), game('18450002')], existing: new Map([['18450002', 10]]) });
    const store = new InMemoryAcqArchiveStore();
    const shared = new MemoryStorageReservationStore();
    const acq = acquireWith((id) => ok(lineup(id), id));
    const summary = await runStartersRecovery(
      dryPlan(['18450001', '18450002']),
      ports({ sql: h.sql, archiveStore: store, reservations: shared, acquireLineups: acq.acquireLineups })
    );
    expect(acq.calls).toHaveLength(0);
    expect(store.putCalls).toBe(0);
    expect(shared.snapshot().active).toEqual({});
    expect(h.log).toEqual([]);
    expect(summary.providerCalls).toBe(0);
    expect(summary.rowsWritten).toBe(0);
    expect(summary.outcomes.map((o) => o.action)).toEqual(['planned', 'skip_complete']);
    expect(summary.admission).toMatchObject({ evaluated: true, allowed: true, reservation: 'preview_only', physicalBoundBytes: 98_304 });
    expect(summary.authorization).toMatch(/^[0-9a-f]{16}$/);
    expect(summary.metrics.queries).toBe(3);
  });

  it('refuses a manifest id that is not a season-2026 Final before admission', async () => {
    const h = memorySql({ games: [game('18450001')] });
    let measured = 0;
    await expect(
      runStartersRecovery(dryPlan(['18450001', '99999999']), ports({ sql: h.sql, measure: async () => (measured++, measurement()) }))
    ).rejects.toThrow(/not season-2026 Final games: 99999999/);
    expect(measured).toBe(0);
  });
});

describe('starters recovery execute', () => {
  it('archives, verifies, certifies from the archive and inserts exactly ten rows', async () => {
    const h = memorySql({ games: [game('18450001')] });
    const store = new InMemoryAcqArchiveStore();
    const reservations = new MemoryStorageReservationStore();
    const acq = acquireWith((id) => ok(lineup(id), id));
    const summary = await runStartersRecovery(
      execPlan(['18450001']),
      ports({ sql: h.sql, archiveStore: store, reservations, acquireLineups: acq.acquireLineups })
    );
    const o = summary.outcomes[0]!;
    expect(o).toMatchObject({ action: 'ready_written', rowsWritten: 10, archiveStatus: 'ARCHIVED', providerCalls: 1 });
    expect(o.archiveKey).toMatch(/^raw\/source=balldontlie\/league=nba\/season=2026\/entity=acq_lineups\/.*scope=game\/scope_id=18450001\//);
    expect(h.inserted[0]).toEqual([...HOME_IDS, ...AWAY_IDS]);
    expect(h.log).toEqual(['begin', 'lock:18450001', 'commit']);
    expect(summary.admission.reservation).toBe('settled');
    expect(reservations.snapshot().active).toEqual({});
    expect(summary.metrics.archiveGzipBytes).toBeGreaterThan(0);
    expect(summary.metrics.providerPayloadBytes).toBeGreaterThan(0);
    expect(GAME_STARTERS_INSERT_ONLY_SQL).not.toMatch(/on conflict|delete|update/i);

    const restored = await restoreStarterRowsFromArchive({
      store,
      key: o.archiveKey!,
      expectedBodySha256: o.bodySha256!,
      game: { gameId: '18450001', season: '2026', homeTeamId: HOME, awayTeamId: AWAY },
      identityIndex: servingIndex([...HOME_IDS, ...AWAY_IDS]),
      observedAt: NOW.toISOString(),
    });
    expect(restored.map((r) => r.playerId)).toEqual([...HOME_IDS, ...AWAY_IDS]);
    expect(new Set(restored.map((r) => r.source))).toEqual(new Set(['bdl_lineups_api_2026']));
  });

  it('refuses a token from a different selection before admission or provider work', async () => {
    const h = memorySql({ games: [game('18450001'), game('18450002')] });
    const acq = acquireWith((id) => ok(lineup(id), id));
    const plan = execPlan(['18450001', '18450002'], ['18450001']);
    await expect(runStartersRecovery(plan, ports({ sql: h.sql, acquireLineups: acq.acquireLineups }))).rejects.toThrow(/does not match/);
    expect(acq.calls).toHaveLength(0);
  });

  it('skips complete games and fails closed on partial games without provider calls', async () => {
    const h = memorySql({ games: [game('18450001'), game('18450002')], existing: new Map([['18450001', 10], ['18450002', 4]]) });
    const acq = acquireWith((id) => ok(lineup(id), id));
    const summary = await runStartersRecovery(execPlan(['18450001', '18450002']), ports({ sql: h.sql, acquireLineups: acq.acquireLineups }));
    expect(summary.outcomes.map((o) => [o.action, o.reason])).toEqual([
      ['skip_complete', null],
      ['fail_partial', 'unexpected_existing_rows=4'],
    ]);
    expect(acq.calls).toHaveLength(0);
    expect(summary.admission.evaluated).toBe(false);
    expect(h.inserted).toHaveLength(0);
  });

  it.each([
    ['another game in the payload', (id: string) => ({ data: lineup(id).data.map((r, i) => (i === 0 ? { ...r, game_id: 1 } : r)) }), /payload_game_mismatch/],
    ['a row without game_id', (id: string) => ({ data: lineup(id).data.map((r, i) => (i === 3 ? { ...r, game_id: undefined } : r)) }), /payload_game_id_missing/],
    ['a third team starter', (id: string) => lineup(id, HOME_IDS, AWAY_IDS, [row(id, '401', '9', 'G')]), /foreign_team_starter/],
    ['one player on both teams', (id: string) => lineup(id, HOME_IDS, ['101', '202', '203', '204', '205']), /duplicate_player/],
    ['four home starters', (id: string) => lineup(id, HOME_IDS.slice(0, 4)), /QUALITY_FAILED|EXPECTED_ABSENCE/],
    ['a duplicated starter row', (id: string) => lineup(id, [...HOME_IDS.slice(0, 4), '101']), /QUALITY_FAILED|EXPECTED_ABSENCE/],
  ])('fails closed on %s and writes nothing', async (_label, build, reason) => {
    const h = memorySql({ games: [game('18450001')] });
    const acq = acquireWith((id) => ok(build(id), id));
    // '401' resolves too, so the shared stage itself reports READY and only the recovery guard can refuse.
    const summary = await runStartersRecovery(
      execPlan(['18450001']),
      ports({ sql: h.sql, acquireLineups: acq.acquireLineups, resolveIdentityIndex: async () => servingIndex([...HOME_IDS, ...AWAY_IDS, '401']) })
    );
    expect(summary.outcomes[0]).toMatchObject({ action: 'fail_closed', archiveStatus: 'ARCHIVED' });
    expect(summary.outcomes[0]!.reason).toMatch(reason);
    expect(h.inserted).toHaveLength(0);
    expect(h.log).toEqual([]);
  });

  it('fails closed when a starter has no canonical identity', async () => {
    const h = memorySql({ games: [game('18450001')] });
    const acq = acquireWith((id) => ok(lineup(id), id));
    const summary = await runStartersRecovery(
      execPlan(['18450001']),
      ports({ sql: h.sql, acquireLineups: acq.acquireLineups, resolveIdentityIndex: async () => servingIndex([...HOME_IDS, ...AWAY_IDS.slice(1)]) })
    );
    expect(summary.outcomes[0]).toMatchObject({ action: 'fail_closed' });
    expect(summary.outcomes[0]!.reason).toMatch(/IDENTITY/);
    expect(h.inserted).toHaveLength(0);
  });

  it('treats an empty lineup as not ready, never as "did not start"', async () => {
    const h = memorySql({ games: [game('18450001')] });
    const acq = acquireWith((id) => ok({ data: [] }, id));
    const summary = await runStartersRecovery(execPlan(['18450001']), ports({ sql: h.sql, acquireLineups: acq.acquireLineups }));
    expect(summary.outcomes[0]).toMatchObject({ action: 'waiting', reason: 'PROVIDER_NOT_READY' });
    expect(h.inserted).toHaveLength(0);
  });

  it('stops the batch on 401/403 and settles the reservation', async () => {
    const ids = ['18450001', '18450002'];
    const h = memorySql({ games: ids.map((id) => game(id)) });
    const reservations = new MemoryStorageReservationStore();
    const acq = acquireWith(() => ({ httpStatus: 403, capture: null }));
    const summary = await runStartersRecovery(execPlan(ids), ports({ sql: h.sql, reservations, acquireLineups: acq.acquireLineups }));
    expect(summary.stopped).toBe('subscription_blocked');
    expect(summary.outcomes.map((o) => o.action)).toEqual(['blocked', 'not_attempted']);
    expect(acq.calls).toHaveLength(1);
    expect(reservations.snapshot().active).toEqual({});
  });

  it('opens the refusal circuit after three 429/timeouts and does not retry beyond it', async () => {
    const ids = ['18450001', '18450002', '18450003', '18450004'];
    const h = memorySql({ games: ids.map((id) => game(id)) });
    const statuses = [429, 0, 429];
    const acq = acquireWith(() => ({ httpStatus: statuses.shift() ?? 200, capture: null }));
    const summary = await runStartersRecovery(execPlan(ids), ports({ sql: h.sql, acquireLineups: acq.acquireLineups }));
    expect(summary.stopped).toBe('provider_refusals');
    expect(summary.outcomes.map((o) => o.reason)).toEqual(['PROVIDER_429', 'NETWORK_TIMEOUT', 'PROVIDER_429', 'provider_refusals']);
    expect(acq.calls).toHaveLength(3);
    expect(h.inserted).toHaveLength(0);
  });

  it('records 5xx as waiting without opening the circuit', async () => {
    const h = memorySql({ games: [game('18450001')] });
    const acq = acquireWith(() => ({ httpStatus: 503, capture: null }));
    const summary = await runStartersRecovery(execPlan(['18450001']), ports({ sql: h.sql, acquireLineups: acq.acquireLineups }));
    expect(summary.outcomes[0]).toMatchObject({ action: 'waiting', reason: 'PROVIDER_5XX' });
    expect(summary.stopped).toBeNull();
  });

  it('enforces the provider-call cap on real HTTP attempts', async () => {
    const ids = ['18450001', '18450002', '18450003'];
    const h = memorySql({ games: ids.map((id) => game(id)) });
    const acq = acquireWith((id) => ok(lineup(id), id));
    const summary = await runStartersRecovery(execPlan(ids, ids, { maxProviderCalls: 2 }), ports({ sql: h.sql, acquireLineups: acq.acquireLineups }));
    expect(summary.providerCalls).toBe(2);
    expect(summary.outcomes.map((o) => o.action)).toEqual(['ready_written', 'ready_written', 'cap_skipped']);
    expect(summary.stopped).toBe('provider_call_cap');
  });

  it('denies admission before any provider request', async () => {
    const h = memorySql({ games: [game('18450001')] });
    const acq = acquireWith((id) => ok(lineup(id), id));
    const summary = await runStartersRecovery(
      execPlan(['18450001']),
      ports({ sql: h.sql, acquireLineups: acq.acquireLineups, measure: async () => measurement({ complete: false }) })
    );
    expect(summary.admission).toMatchObject({ evaluated: true, allowed: false });
    expect(summary.outcomes[0]).toMatchObject({ action: 'admission_denied' });
    expect(acq.calls).toHaveLength(0);
  });

  it('writes nothing when the archive put fails', async () => {
    const h = memorySql({ games: [game('18450001')] });
    const broken: AcqArchiveStore = {
      putIfAbsent: async () => {
        throw new Error('AccessDenied');
      },
      head: async () => null,
      get: async () => null,
    };
    const acq = acquireWith((id) => ok(lineup(id), id));
    const summary = await runStartersRecovery(execPlan(['18450001']), ports({ sql: h.sql, archiveStore: broken, acquireLineups: acq.acquireLineups }));
    expect(summary.outcomes[0]).toMatchObject({ action: 'archive_failed' });
    expect(summary.outcomes[0]!.reason).toMatch(/put_failed/);
    expect(h.inserted).toHaveLength(0);
  });

  it('writes nothing when the archived object does not read back intact', async () => {
    const h = memorySql({ games: [game('18450001')] });
    const real = new InMemoryAcqArchiveStore();
    const tampered: AcqArchiveStore = {
      putIfAbsent: (input) => real.putIfAbsent(input),
      head: (key) => real.head(key),
      get: async (key) => {
        const o = await real.get(key);
        if (!o) return null;
        const { gunzipSync, gzipSync } = await import('node:zlib');
        const env = JSON.parse(gunzipSync(o.body).toString('utf8'));
        env.response.body = env.response.body.replace('"starter":true', '"starter":false');
        return { body: gzipSync(Buffer.from(JSON.stringify(env))), metadata: o.metadata };
      },
    };
    const acq = acquireWith((id) => ok(lineup(id), id));
    const summary = await runStartersRecovery(execPlan(['18450001']), ports({ sql: h.sql, archiveStore: tampered, acquireLineups: acq.acquireLineups }));
    expect(summary.outcomes[0]).toMatchObject({ action: 'archive_failed' });
    expect(summary.outcomes[0]!.reason).toMatch(/archive_verify_failed: .*checksum/);
    expect(h.inserted).toHaveLength(0);
  });

  it('rolls back and continues when the insert fails, then settles', async () => {
    const h = memorySql({ games: [game('18450001')], insertFail: true });
    const reservations = new MemoryStorageReservationStore();
    const acq = acquireWith((id) => ok(lineup(id), id));
    const summary = await runStartersRecovery(execPlan(['18450001']), ports({ sql: h.sql, reservations, acquireLineups: acq.acquireLineups }));
    expect(summary.outcomes[0]).toMatchObject({ action: 'fail_closed', archiveStatus: 'ARCHIVED' });
    expect(summary.outcomes[0]!.reason).toMatch(/permission denied/);
    expect(h.log).toEqual(['begin', 'lock:18450001', 'rollback']);
    expect(reservations.snapshot().active).toEqual({});
  });

  it('skips a game another writer completed between preflight and the transaction', async () => {
    const h = memorySql({ games: [game('18450001')], concurrent: new Map([['18450001', 10]]) });
    const acq = acquireWith((id) => ok(lineup(id), id));
    const summary = await runStartersRecovery(execPlan(['18450001']), ports({ sql: h.sql, acquireLineups: acq.acquireLineups }));
    expect(summary.outcomes[0]).toMatchObject({ action: 'skip_complete', reason: 'concurrent_complete' });
    expect(h.log).toEqual(['begin', 'lock:18450001', 'rollback']);
    expect(h.inserted).toHaveLength(0);
  });

  it('is idempotent: a rerun skips the written game with zero provider calls', async () => {
    const h = memorySql({ games: [game('18450001')] });
    const acq = acquireWith((id) => ok(lineup(id), id));
    const first = await runStartersRecovery(execPlan(['18450001']), ports({ sql: h.sql, acquireLineups: acq.acquireLineups }));
    const second = await runStartersRecovery(
      { ...execPlan(['18450001']), pullRunId: 'rerun' },
      ports({ sql: h.sql, acquireLineups: acq.acquireLineups })
    );
    expect(first.rowsWritten).toBe(10);
    expect(second.outcomes[0]).toMatchObject({ action: 'skip_complete' });
    expect(second.providerCalls).toBe(0);
    expect(acq.calls).toHaveLength(1);
  });

  it('retains the hold, marked not-in-write, when the run fails unexpectedly', async () => {
    const h = memorySql({ games: [game('18450001')] });
    const reservations = new MemoryStorageReservationStore();
    const acq = acquireWith((id) => ok(lineup(id), id));
    const plan = execPlan(['18450001']);
    await expect(
      runStartersRecovery(
        plan,
        ports({
          sql: h.sql,
          reservations,
          acquireLineups: acq.acquireLineups,
          resolveIdentityIndex: async () => {
            throw new Error('identity store unavailable');
          },
        })
      )
    ).rejects.toThrow(/identity store unavailable/);
    const hold = reservations.snapshot().active[plan.pullRunId];
    expect(hold).toBeDefined();
    expect(h.inserted).toHaveLength(0);
  });

  it('throws a plan error for a bad flag before anything runs', () => {
    expect(() => parseStartersRecoveryArgv(['--execute', '--authorize'])).toThrow(StartersRecoveryPlanError);
  });
});

describe('post-write verification', () => {
  it('passes for a recovered game and fails when rows or the archive key do not match', async () => {
    const h = memorySql({ games: [game('18450001')] });
    const store = new InMemoryAcqArchiveStore();
    const acq = acquireWith((id) => ok(lineup(id), id));
    const summary = await runStartersRecovery(execPlan(['18450001']), ports({ sql: h.sql, archiveStore: store, acquireLineups: acq.acquireLineups }));
    const o = summary.outcomes[0]!;
    const stored = (h.inserted[0] ?? []).map((playerId, i) => ({
      team_id: i < 5 ? HOME : AWAY,
      player_id: playerId,
      position: ['G', 'G', 'F', 'F', 'C'][i % 5]!,
      season: '2026',
      source: 'bdl_lineups_api_2026',
    }));
    const query = (rows: typeof stored): StartersRecoverySql['query'] => async (text) => {
      if (text.includes('from analytics.games')) {
        return { rows: [{ season: '2026', status: 'Final', homeTeamId: HOME, awayTeamId: AWAY }] as never[], rowCount: 1 };
      }
      return { rows: rows as never[], rowCount: rows.length };
    };
    const base = {
      store,
      gameId: '18450001',
      archiveKey: o.archiveKey!,
      bodySha256: o.bodySha256!,
      resolveIdentityIndex: async () => servingIndex([...HOME_IDS, ...AWAY_IDS]),
      now: () => NOW,
    };
    const good = await verifyRecoveredGame({ ...base, query: query(stored) });
    expect(good.ok).toBe(true);
    expect(good.checks.map((c) => c.name)).toEqual([
      'game_identity',
      'ten_rows_5_plus_5',
      'distinct_players',
      'season_and_source',
      'archive_object_exists',
      'archive_metadata_sha256',
      'archive_envelope_scope',
      'archive_checksums',
      'archive_restores_rows',
    ]);
    const missingRow = await verifyRecoveredGame({ ...base, query: query(stored.slice(1)) });
    expect(missingRow.ok).toBe(false);
    expect(missingRow.checks.find((c) => c.name === 'ten_rows_5_plus_5')?.ok).toBe(false);
    const wrongKey = await verifyRecoveredGame({ ...base, archiveKey: `${o.archiveKey}x`, query: query(stored) });
    expect(wrongKey.ok).toBe(false);
    expect(wrongKey.checks.find((c) => c.name === 'archive_object_exists')?.ok).toBe(false);
  });
});

describe('M.0B.1 safety boundaries', () => {
  it('refuses execute against an in-memory reservation ledger', async () => {
    const h = memorySql({ games: [game('18450001')] });
    const acq = acquireWith((id) => ok(lineup(id), id));
    await expect(
      runStartersRecovery(
        execPlan(['18450001']),
        ports({ sql: h.sql, acquireLineups: acq.acquireLineups, allowEphemeralReservationsForTests: false })
      )
    ).rejects.toThrow(/shared storage reservation ledger/);
    expect(acq.calls).toHaveLength(0);
  });

  it.each([
    ['another source', measurement({ source: 'starters-recovery-cli' })],
    ['no database snapshot clock', measurement({ databaseObservedAt: null })],
  ])('treats a measurement from %s as unmeasured and makes no provider call', async (_label, m) => {
    const h = memorySql({ games: [game('18450001')] });
    const acq = acquireWith((id) => ok(lineup(id), id));
    const summary = await runStartersRecovery(execPlan(['18450001']), ports({ sql: h.sql, acquireLineups: acq.acquireLineups, measure: async () => m }));
    expect(summary.admission.allowed).toBe(false);
    expect(summary.outcomes[0]).toMatchObject({ action: 'admission_denied' });
    expect(acq.calls).toHaveLength(0);
  });

  it('stops cleanly at the runtime limit and settles', async () => {
    const ids = ['18450001', '18450002'];
    const h = memorySql({ games: ids.map((id) => game(id)) });
    const reservations = new MemoryStorageReservationStore();
    let now = 0;
    const acq = acquireWith((id) => {
      now += 61_000;
      return ok(lineup(id), id);
    });
    const summary = await runStartersRecovery(
      execPlan(ids, ids, { maxRuntimeSeconds: 60 }),
      ports({ sql: h.sql, reservations, acquireLineups: acq.acquireLineups, clockMs: () => now })
    );
    expect(summary.outcomes.map((o) => o.action)).toEqual(['ready_written', 'not_attempted']);
    expect(summary.stopped).toBe('runtime_limit');
    expect(reservations.snapshot().active).toEqual({});
  });

  it('refuses an oversized provider response before archiving it', async () => {
    const h = memorySql({ games: [game('18450001')] });
    const store = new InMemoryAcqArchiveStore();
    const big = { ...lineup('18450001'), padding: 'x'.repeat(70_000) };
    const acq = acquireWith((id) => ok(big, id));
    const summary = await runStartersRecovery(execPlan(['18450001']), ports({ sql: h.sql, archiveStore: store, acquireLineups: acq.acquireLineups }));
    expect(summary.outcomes[0]).toMatchObject({ action: 'fail_closed', archiveKey: null });
    expect(summary.outcomes[0]!.reason).toMatch(/response_too_large/);
    expect(store.putCalls).toBe(0);
    expect(h.inserted).toHaveLength(0);
  });

  it('reconciles a COMMIT error that actually stored the game', async () => {
    const h = memorySql({ games: [game('18450001')], commitFails: 'stored' });
    const acq = acquireWith((id) => ok(lineup(id), id));
    const summary = await runStartersRecovery(execPlan(['18450001']), ports({ sql: h.sql, acquireLineups: acq.acquireLineups }));
    expect(summary.outcomes[0]).toMatchObject({ action: 'ready_written', rowsWritten: 10 });
    expect(summary.outcomes[0]!.reason).toMatch(/commit_error_reconciled_stored/);
    expect(summary.rowsWritten).toBe(10);
  });

  it('reconciles a COMMIT error that stored nothing', async () => {
    const h = memorySql({ games: [game('18450001')], commitFails: 'lost' });
    const acq = acquireWith((id) => ok(lineup(id), id));
    const summary = await runStartersRecovery(execPlan(['18450001']), ports({ sql: h.sql, acquireLineups: acq.acquireLineups }));
    expect(summary.outcomes[0]).toMatchObject({ action: 'fail_closed', rowsWritten: 0 });
    expect(summary.outcomes[0]!.reason).toMatch(/commit_failed_not_stored/);
    expect(summary.rowsWritten).toBe(0);
  });

  it('stops and keeps the hold in-write when a COMMIT outcome cannot be read back', async () => {
    const ids = ['18450001', '18450002'];
    const h = memorySql({ games: ids.map((id) => game(id)), commitFails: 'dead' });
    const reservations = new MemoryStorageReservationStore();
    const acq = acquireWith((id) => ok(lineup(id), id));
    const plan = execPlan(ids);
    await expect(runStartersRecovery(plan, ports({ sql: h.sql, reservations, acquireLineups: acq.acquireLineups }))).rejects.toThrow(
      StartersRecoveryCommitUncertainError
    );
    expect(acq.calls).toEqual(['18450001']);
    expect(reservations.snapshot().active[plan.pullRunId]).toMatchObject({ inWrite: true });
  });

  it('stops when a failed write cannot even roll back, keeping the hold in-write', async () => {
    const ids = ['18450001', '18450002'];
    const h = memorySql({ games: ids.map((id) => game(id)), insertFail: true, rollbackFails: true });
    const reservations = new MemoryStorageReservationStore();
    const acq = acquireWith((id) => ok(lineup(id), id));
    const plan = execPlan(ids);
    await expect(runStartersRecovery(plan, ports({ sql: h.sql, reservations, acquireLineups: acq.acquireLineups }))).rejects.toThrow(
      StartersRecoveryConnectionLostError
    );
    expect(acq.calls).toEqual(['18450001']);
    expect(reservations.snapshot().active[plan.pullRunId]).toMatchObject({ inWrite: true });
  });

  it('marks the hold not-in-write when an unexpected error happens outside a transaction', async () => {
    const h = memorySql({ games: [game('18450001')] });
    const reservations = new MemoryStorageReservationStore();
    const acq = acquireWith((id) => ok(lineup(id), id));
    const plan = execPlan(['18450001']);
    await expect(
      runStartersRecovery(
        plan,
        ports({
          sql: h.sql,
          reservations,
          acquireLineups: acq.acquireLineups,
          resolveIdentityIndex: async () => {
            throw new Error('identity store unavailable');
          },
        })
      )
    ).rejects.toThrow(/identity store unavailable/);
    expect(reservations.snapshot().active[plan.pullRunId]).toMatchObject({ inWrite: false });
  });

  it('counts the limiter\'s own 429 retries against the provider-call cap', async () => {
    const ids = ['18450001', '18450002'];
    const h = memorySql({ games: ids.map((id) => game(id)) });
    const sent: number[] = [];
    const responses = [429, 200, 200];
    const fetchImpl = (async (url: string) => {
      const status = responses.shift() ?? 200;
      sent.push(status);
      const id = new URL(url).searchParams.get('game_ids[]')!;
      return new Response(status === 200 ? JSON.stringify(lineup(id)) : '{}', { status, headers: { 'retry-after': '0' } });
    }) as typeof fetch;
    const summary = await runStartersRecovery(
      execPlan(ids, ids, { maxProviderCalls: 2 }),
      ports({
        sql: h.sql,
        apiKey: 'test-key',
        fetchImpl,
        env: {
          DATA_MODE: 'live_api',
          OFFSEASON_MODE: '0',
          CRON_DRY_RUN: '0',
          BDL_RATE_LIMIT_BACKEND: 'memory',
          BDL_RATE_LIMIT_ALLOW_FAST: '1',
          BDL_RATE_LIMIT_INTERVAL_MS: '1',
          BDL_RATE_LIMIT_RETRY_BASE_MS: '1',
          BDL_RATE_LIMIT_MAX_RETRY_WAIT_MS: '5',
        },
      })
    );
    expect(sent).toEqual([429, 200]);
    expect(summary.providerCalls).toBe(2);
    expect(summary.outcomes.map((o) => o.action)).toEqual(['ready_written', 'cap_skipped']);
    expect(summary.outcomes[0]!.providerCalls).toBe(2);
  });
});
