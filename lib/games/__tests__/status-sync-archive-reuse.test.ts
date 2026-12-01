import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { InMemoryAcqArchiveStore } from '@/lib/acquisition';
import { createMemoryAcqLedgerWriter } from '@/lib/acquisition/ledger-pg';
import { createMemoryLiveRateLimitStore } from '@/lib/balldontlie/live-rate-limit';
import {
  createAcquiringBdlFetch,
  createAcquiringStatusSyncFetchPage,
  GAME_STATUS_SYNC_COLLECTOR,
} from '@/lib/games/status-sync-acquisition';
import {
  GAME_STATUS_REUSE_LOOKUP_LIMIT,
  loadRecentArchivedAttempts,
  RECENT_ARCHIVED_ATTEMPTS_SQL,
  reuseIdenticalArchivedAttempt,
  type RecentArchivedAttempt,
} from '@/lib/games/status-sync-archive-reuse';
import { createMemoryGameStore, runGameStatusSync, type LocalGameRow, type ProviderGame } from '@/lib/games/status-sync';
import { planStatusSyncQueries } from '@/lib/games/status-sync-query';
import { GAME_STATUS_MAX_PAGES } from '@/lib/ops/storage-growth-bounds';

let requestSerial = 0;

const API_KEY = 'test-key-not-real-0000';
const NOW = new Date('2026-10-22T03:15:00.000Z');
const LATER = new Date('2026-10-22T03:30:00.000Z');
const LIVE_ENV: Record<string, string> = {
  DATA_MODE: 'live_api',
  OFFSEASON_MODE: '0',
  CRON_DRY_RUN: '0',
  LIVE_INGESTION_ENABLED: 'true',
  STATUS_SYNC_TARGET_SEASON: '2026',
  BDL_RATE_LIMIT_BACKEND: 'memory',
  BDL_RATE_LIMIT_ALLOW_FAST: '1',
  BDL_RATE_LIMIT_INTERVAL_MS: '1',
  BDL_RATE_LIMIT_MAX_REQUESTS: '1000',
  BDL_RATE_LIMIT_BURST: '1000',
  BDL_RATE_LIMIT_MAX_RETRIES: '0',
};

function game(id: number, status = 'Scheduled'): ProviderGame {
  return {
    id,
    season: 2026,
    status,
    datetime: '2026-10-22T23:30:00.000Z',
    date: '2026-10-22',
    home_team_score: 0,
    visitor_team_score: 0,
    home_team: { id: 13 },
    visitor_team: { id: 14 },
  };
}

const body = (data: ProviderGame[]) => JSON.stringify({ data, meta: { next_cursor: null, per_page: 100 } });

function candidate(partial: Partial<RecentArchivedAttempt> = {}): RecentArchivedAttempt {
  return {
    request_id: 'req-old',
    provider: 'balldontlie',
    endpoint_family: 'games',
    scope_kind: 'query',
    scope_id: 'scope-a',
    page_index: 0,
    body_sha256: 'a'.repeat(64),
    http_status: 200,
    archive_status: 'archived',
    s3_key: 'raw/source=balldontlie/league=nba/season=2026/entity=acq_games/obs_date=2026-10-22/scope=query/scope_id=scope-a/obs=20261022T031500000Z__run=run__req=req-old__p=0000.json.gz',
    envelope_sha256: 'b'.repeat(64),
    parse_ok: true,
    ...partial,
  };
}

const fresh = {
  provider: 'balldontlie',
  endpointFamily: 'games',
  scopeKind: 'query',
  scopeId: 'scope-a',
  pageIndex: 0,
  bodySha256: 'a'.repeat(64),
  httpStatus: 200,
};

function rowsOf(ledger: ReturnType<typeof createMemoryAcqLedgerWriter>): RecentArchivedAttempt[] {
  return [...ledger.rows.values()]
    .filter((row) => row.response_received_at)
    .sort((a, b) => Date.parse(b.response_received_at!) - Date.parse(a.response_received_at!))
    .slice(0, GAME_STATUS_REUSE_LOOKUP_LIMIT)
    .map((row) => ({
      request_id: row.request_id,
      provider: row.provider,
      endpoint_family: row.endpoint_family,
      scope_kind: row.scope_kind,
      scope_id: row.scope_id,
      page_index: row.page_index,
      body_sha256: row.body_sha256,
      http_status: row.http_status,
      archive_status: row.archive_status,
      s3_key: row.s3_key,
      envelope_sha256: row.envelope_sha256,
      parse_ok: row.parse_ok,
    }));
}

function harness(opts: {
  env?: Record<string, string>;
  respond: (url: string) => Response;
  ledger?: ReturnType<typeof createMemoryAcqLedgerWriter>;
  archive?: InMemoryAcqArchiveStore;
  now?: Date;
  lookup?: () => Promise<RecentArchivedAttempt[]>;
  seed?: LocalGameRow[];
}) {
  const ledger = opts.ledger ?? createMemoryAcqLedgerWriter();
  const archive = opts.archive ?? new InMemoryAcqArchiveStore();
  const urls: string[] = [];
  let lookups = 0;
  const fetchPage = createAcquiringStatusSyncFetchPage({
    env: { ...LIVE_ENV, ...(opts.env ?? {}) },
    apiKey: API_KEY,
    archiveStore: archive,
    ledger,
    fetchImpl: async (url) => {
      urls.push(url);
      return opts.respond(url);
    },
    rateLimitStore: createMemoryLiveRateLimitStore(),
    now: () => opts.now ?? NOW,
    newRequestId: () => `req-${++requestSerial}`,
    logger: { error: () => undefined },
    lookupClient: {
      query: async () => {
        lookups += 1;
        return { rows: [] };
      },
    },
  });
  const realLookup = opts.lookup;
  if (realLookup) {
    const client = {
      query: async () => {
        lookups += 1;
        const rows = await realLookup();
        return { rows: rows as unknown as Record<string, unknown>[] };
      },
    };
    return rebuild(opts, ledger, archive, urls, client, () => lookups);
  }
  return { ledger, archive, urls, fetchPage, lookups: () => lookups, store: createMemoryGameStore(opts.seed ?? []) };
}

function rebuild(
  opts: {
    env?: Record<string, string>;
    respond: (url: string) => Response;
    now?: Date;
    seed?: LocalGameRow[];
  },
  ledger: ReturnType<typeof createMemoryAcqLedgerWriter>,
  archive: InMemoryAcqArchiveStore,
  urls: string[],
  lookupClient: { query: () => Promise<{ rows: Record<string, unknown>[] }> },
  lookups: () => number
) {
  const fetchPage = createAcquiringStatusSyncFetchPage({
    env: { ...LIVE_ENV, ...(opts.env ?? {}) },
    apiKey: API_KEY,
    archiveStore: archive,
    ledger,
    fetchImpl: async (url) => {
      urls.push(url);
      return opts.respond(url);
    },
    rateLimitStore: createMemoryLiveRateLimitStore(),
    now: () => opts.now ?? NOW,
    newRequestId: () => `req-${++requestSerial}`,
    logger: { error: () => undefined },
    lookupClient,
  });
  return { ledger, archive, urls, fetchPage, lookups, store: createMemoryGameStore(opts.seed ?? []) };
}

async function run(h: ReturnType<typeof harness>, now = NOW) {
  return runGameStatusSync({
    env: LIVE_ENV,
    now,
    store: h.store,
    fetchPage: h.fetchPage,
    requireAcquisition: true,
    dryRun: false,
    newId: () => 'run-1',
  });
}

describe('reuseIdenticalArchivedAttempt', () => {
  it('matches one complete archived HTTP 200 with the same scope and body', () => {
    expect(reuseIdenticalArchivedAttempt(fresh, [candidate()])?.request_id).toBe('req-old');
  });

  it('rejects a different body, scope, page, status, or archive reference', () => {
    expect(reuseIdenticalArchivedAttempt({ ...fresh, bodySha256: 'c'.repeat(64) }, [candidate()])).toBeNull();
    expect(reuseIdenticalArchivedAttempt({ ...fresh, scopeId: 'scope-b' }, [candidate()])).toBeNull();
    expect(reuseIdenticalArchivedAttempt({ ...fresh, pageIndex: 1 }, [candidate()])).toBeNull();
    expect(reuseIdenticalArchivedAttempt(fresh, [candidate({ archive_status: 'pending' })])).toBeNull();
    expect(reuseIdenticalArchivedAttempt(fresh, [candidate({ archive_status: 'archive_failed' })])).toBeNull();
    expect(reuseIdenticalArchivedAttempt(fresh, [candidate({ parse_ok: null })])).toBeNull();
    expect(reuseIdenticalArchivedAttempt(fresh, [candidate({ parse_ok: false })])).toBeNull();
    expect(reuseIdenticalArchivedAttempt(fresh, [candidate({ http_status: 500 })])).toBeNull();
    expect(reuseIdenticalArchivedAttempt(fresh, [candidate({ s3_key: null })])).toBeNull();
    expect(reuseIdenticalArchivedAttempt(fresh, [candidate({ s3_key: 'raw/other.json.gz' })])).toBeNull();
    expect(reuseIdenticalArchivedAttempt(fresh, [candidate({ envelope_sha256: null })])).toBeNull();
    expect(reuseIdenticalArchivedAttempt({ ...fresh, httpStatus: 200, bodySha256: null }, [candidate()])).toBeNull();
  });

  it('does not reuse a different scope that happens to have the same body hash', () => {
    const other = candidate({ request_id: 'req-other', scope_id: 'scope-b' });
    expect(reuseIdenticalArchivedAttempt(fresh, [other])).toBeNull();
  });

  it('picks the newest matching row when an older identical body reappears', () => {
    const older = candidate({ request_id: 'req-older' });
    const newer = candidate({ request_id: 'req-newer' });
    expect(reuseIdenticalArchivedAttempt(fresh, [newer, older])?.request_id).toBe('req-newer');
  });

  it('bounds the lookup to the family-observed index and a fixed limit', () => {
    expect(GAME_STATUS_REUSE_LOOKUP_LIMIT).toBe(GAME_STATUS_MAX_PAGES * 2 + 2);
    expect(RECENT_ARCHIVED_ATTEMPTS_SQL).toMatch(/where provider = \$1/i);
    expect(RECENT_ARCHIVED_ATTEMPTS_SQL).toMatch(/endpoint_family = \$2/i);
    expect(RECENT_ARCHIVED_ATTEMPTS_SQL).toMatch(/response_received_at is not null/i);
    expect(RECENT_ARCHIVED_ATTEMPTS_SQL).toMatch(/order by response_received_at desc/i);
    expect(RECENT_ARCHIVED_ATTEMPTS_SQL).toMatch(/limit \$3/i);
    expect(RECENT_ARCHIVED_ATTEMPTS_SQL).not.toMatch(/\bjoin\b/i);
  });
});

describe('loadRecentArchivedAttempts', () => {
  it('passes the provider, family, and limit, and drops a malformed row', async () => {
    const calls: unknown[][] = [];
    const rows = await loadRecentArchivedAttempts(
      {
        query: async (sql, params) => {
          calls.push([sql, params]);
          return {
            rows: [
              candidate() as unknown as Record<string, unknown>,
              { request_id: '', provider: 'balldontlie' },
            ],
          };
        },
      },
      { provider: 'balldontlie', endpointFamily: 'games' }
    );
    expect(calls[0][1]).toEqual(['balldontlie', 'games', GAME_STATUS_REUSE_LOOKUP_LIMIT]);
    expect(rows.map((row) => row.request_id)).toEqual(['req-old']);
  });
});

describe('game-status archive reuse flag', () => {
  it('flag absent creates a ledger row and an S3 object', async () => {
    const h = harness({ respond: () => new Response(body([game(501)]), { status: 200 }) });
    const result = await run(h);
    expect(result.status).toBe('success');
    expect(result.inserted).toBe(1);
    expect(h.ledger.rows.size).toBe(1);
    expect(h.archive.putCalls).toBe(1);
    expect(h.lookups()).toBe(0);
    expect(result.acquisition.archivedRequests).toBe(1);
  });

  it('flag 0 creates a ledger row and an S3 object', async () => {
    const h = harness({
      env: { GAME_STATUS_REUSE_IDENTICAL_ARCHIVE: '0' },
      respond: () => new Response(body([game(501)]), { status: 200 }),
    });
    await run(h);
    expect(h.ledger.rows.size).toBe(1);
    expect(h.archive.putCalls).toBe(1);
    expect(h.lookups()).toBe(0);
  });

  it('flag 1 reuses an identical archive and still fetches and writes games', async () => {
    const logs: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((line) => {
      logs.push(String(line));
    });
    const first = harness({
      env: { GAME_STATUS_REUSE_IDENTICAL_ARCHIVE: '1' },
      respond: () => new Response(body([game(501)]), { status: 200 }),
      lookup: async () => [],
    });
    const created = await run(first);
    expect(created.inserted).toBe(1);
    expect(first.urls).toHaveLength(1);
    const original = [...first.ledger.rows.values()][0];
    const originalSnapshot = structuredClone(original);

    const secondStore = createMemoryGameStore([]);
    const second = harness({
      env: { GAME_STATUS_REUSE_IDENTICAL_ARCHIVE: '1' },
      respond: () => new Response(body([game(501)]), { status: 200 }),
      ledger: first.ledger,
      archive: first.archive,
      now: LATER,
      lookup: async () => rowsOf(first.ledger),
    });
    const reused = await runGameStatusSync({
      env: LIVE_ENV,
      now: LATER,
      store: secondStore,
      fetchPage: second.fetchPage,
      requireAcquisition: true,
      dryRun: false,
      newId: () => 'run-2',
    });

    expect(reused.status).toBe('success');
    expect(reused.inserted).toBe(1);
    expect(second.urls).toHaveLength(1);
    expect(first.ledger.rows.size).toBe(1);
    expect(first.archive.putCalls).toBe(1);
    expect(reused.queries[0].requestIds).toEqual([original.request_id]);
    expect([...first.ledger.rows.values()][0]).toEqual(originalSnapshot);
    expect(secondStore.rows.get('501')?.observedAt).toBe(LATER.toISOString());
    expect(originalSnapshot.request_started_at).not.toBe(LATER.toISOString());
    expect(logs.some((line) => line.includes('"phase":"archive_reused"'))).toBe(true);
    expect(logs.some((line) => line.includes('"phase":"provider_fetched"'))).toBe(true);
    spy.mockRestore();
  });

  it('creates a new archive when the provider body changes', async () => {
    const first = harness({
      env: { GAME_STATUS_REUSE_IDENTICAL_ARCHIVE: '1' },
      respond: () => new Response(body([game(501)]), { status: 200 }),
      lookup: async () => [],
    });
    await run(first);
    const second = harness({
      env: { GAME_STATUS_REUSE_IDENTICAL_ARCHIVE: '1' },
      respond: () => new Response(body([game(501, 'Final')]), { status: 200 }),
      ledger: first.ledger,
      archive: first.archive,
      now: LATER,
      lookup: async () => rowsOf(first.ledger),
    });
    const result = await run(second, LATER);
    expect(result.updated + result.inserted + result.unchanged).toBeGreaterThan(0);
    expect(first.ledger.rows.size).toBe(2);
    expect(first.archive.putCalls).toBe(2);
  });

  it('does not reuse a different page of the same body', async () => {
    const first = harness({
      env: { GAME_STATUS_REUSE_IDENTICAL_ARCHIVE: '1' },
      respond: () => new Response(body([game(501)]), { status: 200 }),
      lookup: async () => [],
    });
    await run(first);
    const plan = planStatusSyncQueries({ mode: 'frequent', targetSeason: 2026, now: NOW })[0];
    const second = harness({
      env: { GAME_STATUS_REUSE_IDENTICAL_ARCHIVE: '1' },
      respond: () => new Response(body([game(501)]), { status: 200 }),
      ledger: first.ledger,
      archive: first.archive,
      lookup: async () => rowsOf(first.ledger),
    });
    const page = await second.fetchPage(`https://api.balldontlie.io${plan.path}?${plan.params.toString()}`, {
      plan,
      pageIndex: 1,
      cursor: null,
      pullRunId: 'run-page',
    });
    expect(page.acquisition?.archiveStatuses).toEqual(['ARCHIVED']);
    expect(first.ledger.rows.size).toBe(2);
  });

  it('does not reuse when the lookup fails or the stored reference is invalid', async () => {
    const first = harness({
      env: { GAME_STATUS_REUSE_IDENTICAL_ARCHIVE: '1' },
      respond: () => new Response(body([game(501)]), { status: 200 }),
      lookup: async () => [],
    });
    await run(first);
    const row = [...first.ledger.rows.values()][0];
    row.s3_key = null;

    const broken = harness({
      env: { GAME_STATUS_REUSE_IDENTICAL_ARCHIVE: '1' },
      respond: () => new Response(body([game(501)]), { status: 200 }),
      ledger: first.ledger,
      archive: first.archive,
      lookup: async () => rowsOf(first.ledger),
    });
    await run(broken);
    expect(first.ledger.rows.size).toBe(2);

    const throwing = harness({
      env: { GAME_STATUS_REUSE_IDENTICAL_ARCHIVE: '1' },
      respond: () => new Response(body([game(501)]), { status: 200 }),
      ledger: first.ledger,
      archive: first.archive,
      lookup: async () => {
        throw new Error('db unavailable');
      },
    });
    const logs: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((line) => {
      logs.push(String(line));
    });
    await run(throwing);
    expect(first.ledger.rows.size).toBe(3);
    expect(logs.some((line) => line.includes('"phase":"lookup_failed"'))).toBe(true);
    spy.mockRestore();
  });

  it('does not reuse a pending row', async () => {
    const first = harness({
      env: { GAME_STATUS_REUSE_IDENTICAL_ARCHIVE: '1' },
      respond: () => new Response(body([game(501)]), { status: 200 }),
      lookup: async () => [],
    });
    await run(first);
    [...first.ledger.rows.values()][0].archive_status = 'pending';
    const second = harness({
      env: { GAME_STATUS_REUSE_IDENTICAL_ARCHIVE: '1' },
      respond: () => new Response(body([game(501)]), { status: 200 }),
      ledger: first.ledger,
      archive: first.archive,
      lookup: async () => rowsOf(first.ledger),
    });
    await run(second);
    expect(first.ledger.rows.size).toBe(2);
  });

  it('models an overlap where neither lookup sees the other insert', async () => {
    const ledger = createMemoryAcqLedgerWriter();
    const archive = new InMemoryAcqArchiveStore();
    const make = () =>
      harness({
        env: { GAME_STATUS_REUSE_IDENTICAL_ARCHIVE: '1' },
        respond: () => new Response(body([game(501)]), { status: 200 }),
        ledger,
        archive,
        lookup: async () => [],
      });
    const [a, b] = [make(), make()];
    await Promise.all([run(a), run(b)]);
    expect(ledger.rows.size).toBe(2);
    expect(archive.putCalls).toBe(2);
  });

  it('does not apply the flag to the scoreboard collector', async () => {
    const ledger = createMemoryAcqLedgerWriter();
    const archive = new InMemoryAcqArchiveStore();
    let lookups = 0;
    const fetchPage = createAcquiringBdlFetch(
      {
        env: { ...LIVE_ENV, GAME_STATUS_REUSE_IDENTICAL_ARCHIVE: '1' },
        apiKey: API_KEY,
        archiveStore: archive,
        ledger,
        fetchImpl: async () => new Response(body([game(501)]), { status: 200 }),
        rateLimitStore: createMemoryLiveRateLimitStore(),
        now: () => NOW,
        newRequestId: () => 'scoreboard-req',
        logger: { error: () => undefined },
        lookupClient: {
          query: async () => {
            lookups += 1;
            return { rows: [] };
          },
        },
      },
      {
        collector: { name: 'scoreboard-collector', version: 'test' },
        endpointFamily: 'scoreboard_games',
        defaultWorker: 'scoreboard-collector',
      }
    );
    const plan = planStatusSyncQueries({ mode: 'frequent', targetSeason: 2026, now: NOW })[0];
    const page = await fetchPage(`https://api.balldontlie.io${plan.path}?${plan.params.toString()}`, {
      plan,
      pageIndex: 0,
      cursor: null,
      pullRunId: 'scoreboard-run',
    });
    expect(page.ok).toBe(true);
    expect(page.acquisition?.archiveStatuses).toEqual(['ARCHIVED']);
    expect(ledger.rows.size).toBe(1);
    expect(lookups).toBe(0);
    expect(GAME_STATUS_SYNC_COLLECTOR.name).toBe('game-status-sync');
  });

  it('keeps admission out of the reuse decision', () => {
    const src = readFileSync(new URL('../status-sync-archive-reuse.ts', import.meta.url), 'utf8');
    expect(src).not.toContain('admitPersistentWrite');
    expect(src).not.toContain('fetchBdlLive');
  });
});
