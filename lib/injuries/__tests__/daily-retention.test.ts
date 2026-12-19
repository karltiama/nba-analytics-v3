import { describe, expect, it } from 'vitest';
import type { EntityManifest } from '@/scripts/archive/archive-entity-core';
import {
  compareArchiveToRows,
  INJURY_RETENTION_DAYS_SQL,
  INJURY_RETENTION_DELETE_SQL,
  INJURY_RETENTION_ROWS_SQL,
  runInjuryRetention,
  type InjuryArchiveStore,
  type InjuryRetentionMode,
} from '../daily-retention';

type Row = Record<string, unknown>;
const PREFIX = 'raw/source=existing_ingestion/league=nba/season=2026/entity=raw_player_injuries';
const MANIFEST = `${PREFIX}/_manifest.json`;
const keyFor = (day: string) => `${PREFIX}/dt=${day}/data.jsonl`;

const rowsFor = (day: string, first: number, count = 3): Row[] =>
  Array.from({ length: count }, (_, i) => ({
    snapshot_id: String(first + i),
    pull_run_id: '7',
    provider_player_id: 100 + i,
    status: 'Out',
    raw_payload: { player: { id: 100 + i }, status: 'Out' },
    created_at: new Date(`${day}T18:00:00.000Z`),
  }));
const jsonl = (rows: Row[]) => rows.map((row) => JSON.stringify(row)).join('\n') + '\n';

function setup(input: {
  days: Array<{ day: string; rows: Row[]; expired: boolean; season?: number | null }>;
  objects?: Record<string, string>;
  store?: Partial<InjuryArchiveStore>;
}) {
  const objects = new Map(Object.entries(input.objects ?? {}));
  const deleted: unknown[][] = [];
  const store: InjuryArchiveStore = {
    getText: async (key) => objects.get(key) ?? null,
    createText: async (key, body) => {
      if (objects.has(key)) throw new Error('exists');
      objects.set(key, body);
    },
    putManifest: async (key, body) => void objects.set(key, body),
    ...input.store,
  };
  const query = async (sql: string, params: unknown[] = []) => {
    if (sql === INJURY_RETENTION_DAYS_SQL) {
      return {
        rows: input.days.map((d) => ({
          day: d.day,
          rows: d.rows.length,
          expired: d.expired,
          season: d.season === undefined ? 2026 : d.season,
        })),
      };
    }
    if (sql === INJURY_RETENTION_ROWS_SQL) {
      return { rows: input.days.find((d) => d.day === params[0])!.rows };
    }
    if (sql === INJURY_RETENTION_DELETE_SQL) {
      deleted.push(params);
      return { rows: [{ deleted: params[1] }] };
    }
    throw new Error(`unexpected sql ${sql}`);
  };
  const run = (mode: InjuryRetentionMode, maxDeleteDays?: number) =>
    runInjuryRetention({ query, store, mode, maxDeleteDays, now: new Date('2026-12-20T11:30:00.000Z') });
  return { run, objects, deleted };
}

const OLD = '2026-12-10';
const RECENT = '2026-12-19';

describe('daily injury retention', () => {
  it('backs up finished days and deletes only the expired one', async () => {
    const t = setup({
      days: [
        { day: OLD, rows: rowsFor(OLD, 1), expired: true },
        { day: RECENT, rows: rowsFor(RECENT, 50), expired: false },
      ],
    });
    const report = await t.run('execute');
    expect(report).toMatchObject({ ok: true, archivedRows: 6, deletedRows: 3, deferredDays: 0 });
    expect(t.deleted).toEqual([[OLD, 3, '1', '3']]);
    expect([...t.objects.keys()].sort()).toEqual([MANIFEST, keyFor(OLD), keyFor(RECENT)].sort());
    expect(JSON.parse(t.objects.get(MANIFEST)!)).toMatchObject({ recordCount: 6, partitions: [OLD, RECENT] });
  });

  it('plan writes and deletes nothing', async () => {
    const t = setup({ days: [{ day: OLD, rows: rowsFor(OLD, 1), expired: true }] });
    const report = await t.run('plan');
    expect(report.days[0].backup).toBe('missing');
    expect(t.objects.size).toBe(0);
    expect(t.deleted).toEqual([]);
  });

  it('archive mode backs up without deleting', async () => {
    const t = setup({ days: [{ day: OLD, rows: rowsFor(OLD, 1), expired: true }] });
    expect(await t.run('archive')).toMatchObject({ ok: true, archivedRows: 3, deletedRows: 0 });
    expect(t.deleted).toEqual([]);
  });

  it('keeps a day whose backup differs, leaves the backup alone, and still handles the others', async () => {
    const other = '2026-12-11';
    const changed = rowsFor(OLD, 1);
    changed[1] = { ...changed[1], status: 'Questionable' };
    const t = setup({
      days: [
        { day: OLD, rows: rowsFor(OLD, 1), expired: true },
        { day: other, rows: rowsFor(other, 10), expired: true },
      ],
      objects: { [keyFor(OLD)]: jsonl(changed) },
    });
    const report = await t.run('execute');
    expect(report.ok).toBe(false);
    expect(report.days[0]).toMatchObject({ backup: 'failed', deleted: 0, reason: 'snapshot 2 differs from the backup' });
    expect(t.deleted.map((params) => params[0])).toEqual([other]);
    expect(t.objects.get(keyFor(OLD))).toBe(jsonl(changed));
  });

  it('does not delete when the new backup cannot be read back', async () => {
    const t = setup({
      days: [{ day: OLD, rows: rowsFor(OLD, 1), expired: true }],
      store: { getText: async () => null },
    });
    const report = await t.run('execute');
    expect(report.days[0]).toMatchObject({ backup: 'failed', reason: 'backup could not be read back' });
    expect(t.deleted).toEqual([]);
  });

  it('does not delete when S3 refuses the read or the manifest write', async () => {
    const days = [{ day: OLD, rows: rowsFor(OLD, 1), expired: true }];
    const denied = setup({ days, store: { getText: async () => { throw new Error('AccessDenied'); } } });
    expect((await denied.run('execute')).ok).toBe(false);
    expect(denied.deleted).toEqual([]);
    const noManifest = setup({ days, store: { putManifest: async () => { throw new Error('AccessDenied'); } } });
    const report = await noManifest.run('execute');
    expect(report.days[0].reason).toBe('manifest could not be updated');
    expect(noManifest.deleted).toEqual([]);
  });

  it('keeps days that already left the database in the manifest', async () => {
    const existing = {
      status: 'success', recordCount: 400, partitions: ['2026-11-03', OLD], notes: 'n',
    } as unknown as EntityManifest;
    const t = setup({
      days: [
        { day: OLD, rows: rowsFor(OLD, 1), expired: false },
        { day: RECENT, rows: rowsFor(RECENT, 50), expired: false },
      ],
      objects: { [keyFor(OLD)]: jsonl(rowsFor(OLD, 1)), [MANIFEST]: JSON.stringify(existing) },
    });
    await t.run('execute');
    expect(JSON.parse(t.objects.get(MANIFEST)!)).toMatchObject({
      recordCount: 403,
      partitions: ['2026-11-03', OLD, RECENT],
      dateRange: { from: '2026-11-03', to: RECENT },
    });
  });

  it('limits deletes per run and reports what is left', async () => {
    const days = ['2026-12-08', '2026-12-09', OLD].map((day, i) => ({ day, rows: rowsFor(day, 1 + i * 10), expired: true }));
    const t = setup({ days });
    expect(await t.run('execute', 2)).toMatchObject({ ok: true, deletedRows: 6, deferredDays: 1 });
    expect(t.deleted.map((params) => params[0])).toEqual(['2026-12-08', '2026-12-09']);
  });

  it('reports a day outside every season instead of guessing', async () => {
    const t = setup({ days: [{ day: '2026-07-04', rows: rowsFor('2026-07-04', 1), expired: true, season: null }] });
    const report = await t.run('execute');
    expect(report.ok).toBe(false);
    expect(t.objects.size).toBe(0);
    expect(t.deleted).toEqual([]);
  });

  it('compares row by row, ignoring key order and id type', () => {
    const rows = rowsFor(OLD, 1, 2);
    const copy = rows.map((row) => Object.fromEntries(Object.entries({ ...row, snapshot_id: Number(row.snapshot_id) }).reverse()));
    expect(compareArchiveToRows(jsonl(copy), rows)).toBeNull();
    expect(compareArchiveToRows(jsonl(rows.slice(0, 1)), rows)).toMatch(/1 rows, database has 2/);
    expect(compareArchiveToRows('{broken\n' + jsonl(rows.slice(1)), rows)).toMatch(/not valid JSON/);
  });
});
