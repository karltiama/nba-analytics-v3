/**
 * Daily backup and cleanup of an append-only raw table, one finished Eastern day at a time.
 *
 * 1. Every finished day is written once to S3 under the same keys the season archiver uses.
 * 2. A day older than the retention window is deleted only after every database row has been compared
 *    with the S3 copy read back in this run.
 *
 * The table needs a bigint snapshot_id and a created_at column. Deletes go through a SECURITY DEFINER
 * function that repeats the age, count and id checks in SQL. Specs: lib/injuries/daily-retention.ts,
 * lib/odds/daily-retention.ts.
 */

import {
  buildEntityPrefix,
  buildPartitionKey,
  isSuccessfulCompleteManifest,
  type EntityManifest,
} from '@/scripts/archive/archive-entity-core';

export type RawRetentionSpec = {
  /** Archive entity, as in scripts/archive/entity-registry.ts. */
  entity: string;
  /** Schema-qualified table. */
  table: string;
  retentionDays: number;
  maxDeleteDays: number;
  /** The SQL delete function refuses a larger day. */
  maxDayRows: number;
  notes: string;
  daysSql: string;
  rowsSql: string;
  deleteSql: string;
};

/** Builds the day list and row SQL for a table. Only constant identifiers are interpolated. */
export function rawRetentionSql(table: string, deleteFunction: string): Pick<RawRetentionSpec, 'daysSql' | 'rowsSql' | 'deleteSql'> {
  if (!/^[a-z_]+\.[a-z_]+$/.test(table) || !/^[a-z_]+\.[a-z_]+$/.test(deleteFunction)) {
    throw new Error('retention identifiers must be schema.name');
  }
  return {
    daysSql: `
WITH days AS (
  SELECT (created_at AT TIME ZONE 'America/New_York')::date AS d, count(*)::int AS n
  FROM ${table}
  WHERE (created_at AT TIME ZONE 'America/New_York')::date < (now() AT TIME ZONE 'America/New_York')::date
  GROUP BY 1
),
seasons AS (
  SELECT trim(both from season)::int AS season,
         min((start_time AT TIME ZONE 'America/New_York')::date) AS first_day,
         max((start_time AT TIME ZONE 'America/New_York')::date) AS last_day
  FROM analytics.games
  WHERE trim(both from season) ~ '^[0-9]{4}$' AND start_time IS NOT NULL
  GROUP BY 1
)
SELECT to_char(days.d, 'YYYY-MM-DD') AS day,
       days.n AS rows,
       days.d < (now() AT TIME ZONE 'America/New_York')::date - $1::int AS expired,
       (SELECT max(s.season) FROM seasons s WHERE days.d BETWEEN s.first_day AND s.last_day) AS season
FROM days
ORDER BY days.d`,
    rowsSql: `
SELECT * FROM ${table}
WHERE (created_at AT TIME ZONE 'America/New_York')::date = $1::date
ORDER BY snapshot_id`,
    deleteSql: `SELECT ${deleteFunction}($1::date, $2::int, $3::bigint, $4::bigint) AS deleted`,
  };
}

export type RetentionQuery = (
  sql: string,
  params?: unknown[]
) => Promise<{ rows: Array<Record<string, unknown>> }>;

export type RetentionArchiveStore = {
  /** null only when the object does not exist. Any other read error must throw. */
  getText(key: string): Promise<string | null>;
  /** Create-only write. Throws if the key already exists. */
  createText(key: string, body: string): Promise<void>;
  putManifest(key: string, body: string): Promise<void>;
};

export type RetentionMode = 'plan' | 'archive' | 'execute';

export type RetentionDayResult = {
  day: string;
  season: number | null;
  rows: number;
  expired: boolean;
  backup: 'created' | 'verified' | 'missing' | 'failed';
  deleted: number;
  reason: string | null;
};

export type RetentionReport = {
  mode: RetentionMode;
  ok: boolean;
  days: RetentionDayResult[];
  archivedRows: number;
  deletedRows: number;
  /** Expired days left for a later run because of the per-run limit. */
  deferredDays: number;
};

type DayRow = {
  day: string;
  rows: number;
  expired: boolean;
  season: number | null;
};

function toJsonLines(rows: readonly unknown[]): string {
  return rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length > 0 ? '\n' : '');
}

/** bigint columns arrive as strings or numbers depending on the pg parser in use. */
const ID_COLUMNS = new Set(['snapshot_id', 'pull_run_id']);

function canonical(value: unknown, key?: string): string {
  if (key != null && ID_COLUMNS.has(key) && value != null) return JSON.stringify(String(value));
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item)).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v, k)}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/** Returns null when both sides hold exactly the same rows, otherwise the first difference found. */
export function compareArchiveToRows(text: string, rows: ReadonlyArray<Record<string, unknown>>): string | null {
  const archived = new Map<string, string>();
  let lines = 0;
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    lines += 1;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return `backup line ${lines} is not valid JSON`;
    }
    archived.set(String(parsed.snapshot_id), canonical(parsed));
  }
  if (lines !== rows.length) return `backup has ${lines} rows, database has ${rows.length}`;
  for (const row of rows) {
    const id = String(row.snapshot_id);
    const copy = archived.get(id);
    if (copy == null) return `snapshot ${id} is missing from the backup`;
    if (copy !== canonical(JSON.parse(JSON.stringify(row)))) return `snapshot ${id} differs from the backup`;
  }
  return null;
}

/** Adds days to the season manifest. It never drops a day whose rows have left the database. */
export function mergeRetentionManifest(spec: RawRetentionSpec, args: {
  existing: EntityManifest | null;
  entityPrefix: string;
  season: number;
  added: ReadonlyArray<{ day: string; rows: number }>;
  nowIso: string;
}): EntityManifest {
  const base = isSuccessfulCompleteManifest(args.existing) ? args.existing : null;
  const known = new Set(base?.partitions ?? []);
  const fresh = args.added.filter((item) => !known.has(item.day));
  const partitions = [...known, ...fresh.map((item) => item.day)].sort();
  return {
    schemaVersion: 1,
    s3Prefix: args.entityPrefix,
    exportMode: 'full',
    source: 'existing_ingestion',
    league: 'nba',
    season: args.season,
    entity: spec.entity,
    sourceTable: spec.table,
    exportedAt: args.nowIso,
    recordCount: (base?.recordCount ?? 0) + fresh.reduce((sum, item) => sum + item.rows, 0),
    dateRange: partitions.length > 0 ? { from: partitions[0], to: partitions[partitions.length - 1] } : null,
    partitions,
    status: 'success',
    notes: base?.notes ?? spec.notes,
  };
}

export async function runRawRetention(spec: RawRetentionSpec, input: {
  query: RetentionQuery;
  store: RetentionArchiveStore;
  mode: RetentionMode;
  rawPrefix?: string;
  now?: Date;
  maxDeleteDays?: number;
}): Promise<RetentionReport> {
  const { query, store, mode } = input;
  const rawPrefix = (input.rawPrefix?.trim() || 'raw').replace(/\/+$/, '');
  const nowIso = (input.now ?? new Date()).toISOString();
  const maxDeleteDays = input.maxDeleteDays ?? spec.maxDeleteDays;

  const found = await query(spec.daysSql, [spec.retentionDays]);
  const days: DayRow[] = found.rows.map((row) => ({
    day: String(row.day),
    rows: Number(row.rows),
    expired: row.expired === true,
    season: row.season == null ? null : Number(row.season),
  }));

  const results: RetentionDayResult[] = [];
  const inStore = new Map<number, Array<{ day: string; rows: number }>>();
  const verifiedRows = new Map<string, Array<Record<string, unknown>>>();
  let archivedRows = 0;
  let checkedExpired = 0;
  let deferredDays = 0;

  for (const item of days) {
    const result: RetentionDayResult = {
      day: item.day,
      season: item.season,
      rows: item.rows,
      expired: item.expired,
      backup: 'missing',
      deleted: 0,
      reason: null,
    };
    if (item.season == null) {
      result.backup = 'failed';
      result.reason = 'no season in analytics.games covers this day';
      results.push(result);
      continue;
    }
    if (item.expired && checkedExpired >= maxDeleteDays) {
      deferredDays += 1;
      continue;
    }
    if (item.expired) checkedExpired += 1;
    results.push(result);

    try {
      const key = buildPartitionKey(buildEntityPrefix(rawPrefix, item.season, spec.entity), item.day);
      let copy = await store.getText(key);
      const existed = copy != null;
      if (copy == null && mode === 'plan') continue;

      const rows = (await query(spec.rowsSql, [item.day])).rows;
      if (copy == null) {
        await store.createText(key, toJsonLines(rows));
        copy = await store.getText(key);
        if (copy == null) throw new Error('backup could not be read back');
      }
      const difference = compareArchiveToRows(copy, rows);
      if (difference) throw new Error(difference);

      result.backup = existed ? 'verified' : 'created';
      if (!existed) archivedRows += rows.length;
      const list = inStore.get(item.season) ?? [];
      list.push({ day: item.day, rows: rows.length });
      inStore.set(item.season, list);
      if (item.expired) verifiedRows.set(item.day, rows);
    } catch (err) {
      result.backup = 'failed';
      result.reason = err instanceof Error ? err.message : 'backup failed';
    }
  }

  const manifestFailed = new Set<number>();
  if (mode !== 'plan') {
    for (const [season, added] of inStore) {
      try {
        const entityPrefix = buildEntityPrefix(rawPrefix, season, spec.entity);
        const manifestKey = `${entityPrefix}/_manifest.json`;
        const text = await store.getText(manifestKey);
        const existing = text == null ? null : (JSON.parse(text) as EntityManifest);
        const known = new Set(existing?.partitions ?? []);
        if (isSuccessfulCompleteManifest(existing) && added.every((item) => known.has(item.day))) continue;
        const merged = mergeRetentionManifest(spec, { existing, entityPrefix, season, added, nowIso });
        await store.putManifest(manifestKey, JSON.stringify(merged, null, 2) + '\n');
      } catch {
        manifestFailed.add(season);
      }
    }
  }

  let deletedRows = 0;
  for (const result of results) {
    if (result.season != null && manifestFailed.has(result.season)) {
      result.reason ??= 'manifest could not be updated';
      continue;
    }
    const rows = verifiedRows.get(result.day);
    if (mode !== 'execute' || !rows || rows.length === 0) continue;
    try {
      const response = await query(spec.deleteSql, [
        result.day,
        rows.length,
        String(rows[0].snapshot_id),
        String(rows[rows.length - 1].snapshot_id),
      ]);
      result.deleted = Number(response.rows[0]?.deleted ?? 0);
      deletedRows += result.deleted;
    } catch (err) {
      result.reason = err instanceof Error ? err.message : 'delete failed';
    }
  }

  return {
    mode,
    ok: results.every((result) => result.reason == null),
    days: results,
    archivedRows,
    deletedRows,
    deferredDays,
  };
}
