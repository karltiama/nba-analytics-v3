import { describe, expect, it } from 'vitest';
import type { RetentionArchiveStore } from '@/lib/retention/daily-raw-retention';
import { ODDS_RETENTION_DAYS, ODDS_RETENTION_SPEC, runOddsRetention } from '../daily-retention';
import { INJURY_RETENTION_SPEC } from '@/lib/injuries/daily-retention';

const PREFIX = 'raw/source=existing_ingestion/league=nba/season=2026/entity=raw_odds_snapshots';
type Row = Record<string, unknown>;
const rowsFor = (day: string, first: number): Row[] =>
  [0, 1].map((i) => ({
    snapshot_id: String(first + i),
    pull_run_id: '9',
    game_id: '21718300',
    vendor: i === 0 ? 'draftkings' : 'fanduel',
    spread_home_value: '-3.5',
    raw_payload: { vendor: i, odds: { a: 1 } },
    created_at: new Date(`${day}T20:00:00.000Z`),
  }));

function setup(days: Array<{ day: string; expired: boolean; rows: Row[] }>) {
  const objects = new Map<string, string>();
  const deleted: unknown[][] = [];
  const store: RetentionArchiveStore = {
    getText: async (key) => objects.get(key) ?? null,
    createText: async (key, body) => {
      if (objects.has(key)) throw new Error('exists');
      objects.set(key, body);
    },
    putManifest: async (key, body) => void objects.set(key, body),
  };
  const sqls: string[] = [];
  const query = async (sql: string, params: unknown[] = []) => {
    sqls.push(sql);
    if (sql === ODDS_RETENTION_SPEC.daysSql) {
      expect(params).toEqual([ODDS_RETENTION_DAYS]);
      return { rows: days.map((d) => ({ day: d.day, rows: d.rows.length, expired: d.expired, season: 2026 })) };
    }
    if (sql === ODDS_RETENTION_SPEC.rowsSql) return { rows: days.find((d) => d.day === params[0])!.rows };
    if (sql === ODDS_RETENTION_SPEC.deleteSql) {
      deleted.push(params);
      return { rows: [{ deleted: params[1] }] };
    }
    throw new Error(`unexpected sql ${sql}`);
  };
  return { store, query, objects, deleted, sqls };
}

describe('daily raw odds retention', () => {
  it('backs up odds days under the odds entity and deletes only the expired one', async () => {
    const t = setup([
      { day: '2026-12-01', expired: true, rows: rowsFor('2026-12-01', 1) },
      { day: '2026-12-20', expired: false, rows: rowsFor('2026-12-20', 50) },
    ]);
    const report = await runOddsRetention({ query: t.query, store: t.store, mode: 'execute' });
    expect(report).toMatchObject({ ok: true, archivedRows: 4, deletedRows: 2 });
    expect(t.deleted).toEqual([['2026-12-01', 2, '1', '2']]);
    expect([...t.objects.keys()].sort()).toEqual([
      `${PREFIX}/_manifest.json`,
      `${PREFIX}/dt=2026-12-01/data.jsonl`,
      `${PREFIX}/dt=2026-12-20/data.jsonl`,
    ]);
    expect(JSON.parse(t.objects.get(`${PREFIX}/_manifest.json`)!)).toMatchObject({
      entity: 'raw_odds_snapshots',
      sourceTable: 'raw.odds_snapshots',
      recordCount: 4,
    });
  });

  it('never touches the injury table', async () => {
    const t = setup([{ day: '2026-12-01', expired: true, rows: rowsFor('2026-12-01', 1) }]);
    await runOddsRetention({ query: t.query, store: t.store, mode: 'execute' });
    for (const sql of t.sqls) expect(sql).not.toContain('player_injuries');
    expect(ODDS_RETENTION_SPEC.deleteSql).toContain('raw.expire_odds_snapshots_day(');
    expect(INJURY_RETENTION_SPEC.deleteSql).toContain('raw.expire_player_injuries_day(');
  });
});
