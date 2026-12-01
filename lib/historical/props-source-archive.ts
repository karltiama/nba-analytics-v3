/**
 * Publish and read one game's lossless restoration object.
 * The pointer is written only after the object is stored and its checksum matches.
 * A different preserved body conflicts. The previous object stays.
 */

import type { ClientBase } from 'pg';
import { PropsArchiveError, type PropsObjectStore } from '@/lib/historical/props-observation-archive';
import { PROPS_ARCHIVE_MAX_COMPRESSED_BYTES, PROPS_ARCHIVE_MAX_DECOMPRESSED_BYTES, PROPS_ARCHIVE_MAX_POINTER_BYTES, sha256Buffer } from '@/lib/historical/props-observation';
import { claimPublicationOwner } from '@/lib/historical/props-publication-owner';
import {
  CLOSING_CASTS,
  CLOSING_COLUMNS,
  CLOSING_RELATION,
  CLOSING_UDTS,
  FIRST_SEEN_CASTS,
  FIRST_SEEN_COLUMNS,
  FIRST_SEEN_RELATION,
  FIRST_SEEN_UDTS,
  RESTORATION_MAX_ROWS,
  SNAPSHOT_CASTS,
  SNAPSHOT_COLUMNS,
  SNAPSHOT_RELATION,
  SNAPSHOT_UDTS,
  PROPS_SOURCE_RESTORATION_SCHEMA,
  type RestorationCell,
  type SourceRestorationArtifact,
  assertRelationContract,
  assertRestoration,
  buildRestorationArtifact,
  decodeRestoration,
  encodeRestoration,
  restorationChecksum,
} from '@/lib/historical/props-source-restoration';

export const PROPS_RESTORATION_PREFIX = 'historical-props/schema=props-source-restoration.v1';
export const PROPS_CERTIFICATION_PREFIX = 'historical-props/certification/synthetic/';

const ALLOWED_RELATIONS = new Set([
  SNAPSHOT_RELATION,
  CLOSING_RELATION,
  FIRST_SEEN_RELATION,
  'm10b_synthetic.player_prop_snapshots_v2',
  'm10b_synthetic.prop_decision_lines',
  'm10b_synthetic.prop_first_seen_lines',
  'm10b_restore.player_prop_snapshots_v2',
  'm10b_restore.prop_decision_lines',
  'm10b_restore.prop_first_seen_lines',
  'm10c2_canary.player_prop_snapshots_v2',
  'm10c2_canary.prop_decision_lines',
  'm10c2_canary.prop_first_seen_lines',
]);

export type RestorationPointer = {
  schema: typeof PROPS_SOURCE_RESTORATION_SCHEMA;
  gameId: string;
  objectKey: string;
  objectSha256: string;
  snapshotCount: number;
  closingCount: number;
  firstSeenCount: number;
  snapshotChecksum: string;
  closingChecksum: string;
  firstSeenChecksum: string;
  checksum: string;
  provenance: 'relational_copy';
  sourceCoverage: 'unavailable';
  coverageComplete: boolean;
};

export function restorationObjectKey(gameId: string, checksum: string): string {
  if (!/^[0-9]+$/.test(gameId)) throw new PropsArchiveError('not_covered', 'restoration game id is invalid');
  if (!/^[0-9a-f]{64}$/.test(checksum)) throw new PropsArchiveError('corrupt', 'object checksum is invalid');
  return `${PROPS_RESTORATION_PREFIX}/game=${gameId}/objects/${checksum}.json.gz`;
}

export function restorationPointerKey(gameId: string): string {
  if (!/^[0-9]+$/.test(gameId)) throw new PropsArchiveError('not_covered', 'restoration game id is invalid');
  return `${PROPS_RESTORATION_PREFIX}/game=${gameId}/published.json`;
}

function quotedRelation(relation: string): string {
  if (!ALLOWED_RELATIONS.has(relation)) throw new PropsArchiveError('not_covered', 'restoration relation is not allowed');
  const [schema, table] = relation.split('.');
  if (!schema || !table || !/^[a-z0-9_]+$/.test(schema) || !/^[a-z0-9_]+$/.test(table)) {
    throw new PropsArchiveError('not_covered', 'restoration relation is not allowed');
  }
  return `"${schema}"."${table}"`;
}

function textCells(row: Record<string, unknown>, columns: readonly string[]): RestorationCell[] {
  return columns.map((column) => {
    const value = row[column];
    if (value == null) return null;
    return String(value);
  });
}

async function assertLiveContract(
  client: ClientBase,
  relation: string,
  names: readonly string[],
  udts: readonly string[]
): Promise<void> {
  const [schema, table] = relation.split('.');
  const found = await client.query<{ column_name: string; udt_name: string }>(
    `SELECT column_name, udt_name
       FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = $2
      ORDER BY ordinal_position`,
    [schema, table]
  );
  assertRelationContract(
    found.rows.map((row) => ({ name: row.column_name, udt: row.udt_name })),
    names,
    udts
  );
}

async function selectRows(
  client: ClientBase,
  relation: string,
  columns: readonly string[],
  gameId: string,
  gameCast: 'integer' | 'text',
  orderBy: string,
  cursor: string,
  maxRows: number,
  budget: { remaining: number }
): Promise<RestorationCell[][]> {
  const select = columns.map((column) => `"${column}"::text`).join(', ');
  const sql = `SELECT ${select} FROM ${quotedRelation(relation)} WHERE game_id = $1::${gameCast} ORDER BY ${orderBy}`;
  await client.query(`DECLARE ${cursor} NO SCROLL CURSOR FOR ${sql}`, [gameCast === 'integer' ? Number(gameId) : gameId]);
  const rows: RestorationCell[][] = [];
  try {
    for (;;) {
      const batch = await client.query<Record<string, unknown>>(`FETCH 200 FROM ${cursor}`);
      if (batch.rows.length === 0) break;
      for (const row of batch.rows) {
        const cells = textCells(row, columns);
        const lineBytes = Buffer.byteLength(`${JSON.stringify(cells)}\n`, 'utf8');
        if (rows.length >= maxRows || budget.remaining < lineBytes) {
          throw new PropsArchiveError('too_large', 'restoration extraction exceeds the cap');
        }
        budget.remaining -= lineBytes;
        rows.push(cells);
      }
    }
    return rows;
  } finally {
    await client.query(`CLOSE ${cursor}`).catch(() => undefined);
  }
}

export async function readConsistentSource(
  client: ClientBase,
  input: {
    gameId: string;
    snapshotRelation?: string;
    closingRelation?: string;
    firstSeenRelation?: string;
    maxRows?: number;
    maxLogicalBytes?: number;
  }
): Promise<SourceRestorationArtifact> {
  if (!/^[0-9]+$/.test(input.gameId)) throw new PropsArchiveError('not_covered', 'restoration game id is invalid');
  const maxRows = input.maxRows ?? RESTORATION_MAX_ROWS;
  const budget = { remaining: input.maxLogicalBytes ?? PROPS_ARCHIVE_MAX_DECOMPRESSED_BYTES };
  const snapshotRelation = input.snapshotRelation ?? SNAPSHOT_RELATION;
  const closingRelation = input.closingRelation ?? CLOSING_RELATION;
  const firstSeenRelation = input.firstSeenRelation ?? FIRST_SEEN_RELATION;
  let opened = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    opened = true;
    await client.query("SET LOCAL statement_timeout = '8s'");
    await client.query("SET LOCAL idle_in_transaction_session_timeout = '8s'");
    await client.query("SET LOCAL TIME ZONE 'UTC'");
    await client.query("SET LOCAL DateStyle = 'ISO, YMD'");
    await client.query("SET LOCAL extra_float_digits = 3");
    await client.query("SET LOCAL bytea_output = 'hex'");
    await assertLiveContract(client, snapshotRelation, SNAPSHOT_COLUMNS, SNAPSHOT_UDTS);
    await assertLiveContract(client, closingRelation, CLOSING_COLUMNS, CLOSING_UDTS);
    await assertLiveContract(client, firstSeenRelation, FIRST_SEEN_COLUMNS, FIRST_SEEN_UDTS);
    const snapshots = await selectRows(client, snapshotRelation, SNAPSHOT_COLUMNS, input.gameId, 'integer', 'id::text', 'restore_snap', maxRows, budget);
    const closing = await selectRows(client, closingRelation, CLOSING_COLUMNS, input.gameId, 'text', 'player_id, sportsbook, prop_type, side', 'restore_close', maxRows, budget);
    const firstSeen = await selectRows(client, firstSeenRelation, FIRST_SEEN_COLUMNS, input.gameId, 'text', 'player_id, sportsbook, prop_type, side', 'restore_first', maxRows, budget);
    return buildRestorationArtifact({
      gameId: input.gameId,
      snapshots,
      closing,
      firstSeen,
      snapshotRelation,
      closingRelation,
      firstSeenRelation,
    });
  } finally {
    if (opened) await client.query('ROLLBACK').catch(() => undefined);
  }
}

export async function restoreRelation(
  client: ClientBase,
  relation: string,
  columns: readonly string[],
  casts: readonly string[],
  rows: RestorationCell[][]
): Promise<number> {
  if (columns.length !== casts.length) throw new PropsArchiveError('corrupt', 'restoration casts do not match the columns');
  const columnSql = columns.map((column) => `"${column}"`).join(', ');
  const values = casts.map((cast, index) => `$${index + 1}::${cast}`).join(', ');
  const sql = `INSERT INTO ${quotedRelation(relation)} (${columnSql}) VALUES (${values})`;
  for (const row of rows) {
    await client.query(sql, row);
  }
  return rows.length;
}

export async function restoreArtifact(
  client: ClientBase,
  artifact: SourceRestorationArtifact,
  targets: { snapshots: string; closing: string; firstSeen: string }
): Promise<{ snapshots: number; closing: number; firstSeen: number }> {
  assertRestoration(artifact);
  return {
    snapshots: await restoreRelation(client, targets.snapshots, SNAPSHOT_COLUMNS, SNAPSHOT_CASTS, artifact.snapshots.rows),
    closing: await restoreRelation(client, targets.closing, CLOSING_COLUMNS, CLOSING_CASTS, artifact.closing.rows),
    firstSeen: await restoreRelation(client, targets.firstSeen, FIRST_SEEN_COLUMNS, FIRST_SEEN_CASTS, artifact.firstSeen.rows),
  };
}

function pointerFor(artifact: SourceRestorationArtifact, objectSha256: string, key: string, coverageComplete: boolean): RestorationPointer {
  return {
    schema: PROPS_SOURCE_RESTORATION_SCHEMA,
    gameId: artifact.gameId,
    objectKey: key,
    objectSha256,
    snapshotCount: artifact.snapshots.rowCount,
    closingCount: artifact.closing.rowCount,
    firstSeenCount: artifact.firstSeen.rowCount,
    snapshotChecksum: artifact.snapshots.checksum,
    closingChecksum: artifact.closing.checksum,
    firstSeenChecksum: artifact.firstSeen.checksum,
    checksum: restorationChecksum(artifact),
    provenance: 'relational_copy',
    sourceCoverage: 'unavailable',
    coverageComplete,
  };
}

export async function publishRestoration(
  store: PropsObjectStore,
  artifact: SourceRestorationArtifact,
  input: { coverageComplete: boolean }
): Promise<{ status: 'created' | 'idempotent'; requests: number; compressedBytes: number; logicalBytes: number; pointer: RestorationPointer }> {
  const claim = await claimPublicationOwner(store, artifact.gameId, 'restoration');
  if (claim === 'blocked') throw new PropsArchiveError('conflict', 'restoration publication does not own this game');
  if (claim === 'corrupt') throw new PropsArchiveError('corrupt', 'publication owner is unreadable');
  if (claim === 'denied') throw new PropsArchiveError('not_covered', 'publication owner is not writable');
  const encoded = encodeRestoration(artifact);
  const key = restorationObjectKey(artifact.gameId, encoded.sha256);
  let requests = 1;
  const put = await store.putIfAbsent(key, encoded.body, 'application/gzip');
  if (put === 'exists') {
    requests += 1;
    const existing = await store.get(key, PROPS_ARCHIVE_MAX_COMPRESSED_BYTES);
    if (!existing || sha256Buffer(existing.body) !== encoded.sha256) {
      throw new PropsArchiveError('conflict', 'a restoration object key already holds different bytes');
    }
  }
  const pointer = pointerFor(artifact, encoded.sha256, key, input.coverageComplete);
  const pointerBody = Buffer.from(`${JSON.stringify(pointer)}\n`, 'utf8');
  if (pointerBody.length > PROPS_ARCHIVE_MAX_POINTER_BYTES) throw new PropsArchiveError('too_large', 'restoration pointer exceeds the cap');
  const pointerKey = restorationPointerKey(artifact.gameId);
  requests += 1;
  const current = await store.get(pointerKey, PROPS_ARCHIVE_MAX_POINTER_BYTES);
  if (!current) {
    requests += 1;
    const created = await store.putPointer(pointerKey, pointerBody, { ifNoneMatch: '*' });
    if (created === 'conflict') throw new PropsArchiveError('conflict', 'a restoration pointer was created concurrently');
    return { status: 'created', requests, compressedBytes: encoded.body.length, logicalBytes: encoded.logicalBytes, pointer };
  }
  let previous: RestorationPointer;
  try {
    previous = JSON.parse(current.body.toString('utf8')) as RestorationPointer;
  } catch {
    throw new PropsArchiveError('corrupt', 'restoration pointer is not json');
  }
  if (previous.objectSha256 === encoded.sha256 && previous.coverageComplete === input.coverageComplete && previous.checksum === pointer.checksum) {
    return { status: 'idempotent', requests, compressedBytes: encoded.body.length, logicalBytes: encoded.logicalBytes, pointer: previous };
  }
  throw new PropsArchiveError('conflict', 'a preserved restoration artifact is not replaced');
}

export async function readRestoration(
  store: PropsObjectStore,
  gameId: string
): Promise<{ artifact: SourceRestorationArtifact; pointer: RestorationPointer; requests: number; bytes: number }> {
  let requests = 1;
  const pointerObject = await store.get(restorationPointerKey(gameId), PROPS_ARCHIVE_MAX_POINTER_BYTES);
  if (!pointerObject) throw new PropsArchiveError('missing', 'no published restoration archive for this game');
  const pointer = JSON.parse(pointerObject.body.toString('utf8')) as RestorationPointer;
  if (pointer.schema !== PROPS_SOURCE_RESTORATION_SCHEMA) throw new PropsArchiveError('unsupported_schema', 'restoration pointer schema is unsupported');
  if (pointer.gameId !== gameId) throw new PropsArchiveError('corrupt', 'restoration pointer names another game');
  if (pointer.provenance !== 'relational_copy' || pointer.sourceCoverage !== 'unavailable') {
    throw new PropsArchiveError('incomplete', 'a restoration pointer must not invent observation provenance');
  }
  requests += 1;
  const object = await store.get(pointer.objectKey, PROPS_ARCHIVE_MAX_COMPRESSED_BYTES);
  if (!object) throw new PropsArchiveError('incomplete', 'the published restoration object is missing');
  const artifact = await decodeRestoration(object.body, pointer.objectSha256);
  if (artifact.gameId !== gameId) throw new PropsArchiveError('corrupt', 'restoration object names another game');
  if (restorationChecksum(artifact) !== pointer.checksum) throw new PropsArchiveError('corrupt', 'restoration checksum does not match the pointer');
  return { artifact, pointer, requests, bytes: pointerObject.body.length + object.body.length };
}

/**
 * Writes `body` only when `rememberedEtag` is still the current pointer etag.
 * A remembered etag from an older pointer does not match a newer pointer, and no write happens.
 */
export async function rollbackRestorationPointer(
  store: PropsObjectStore,
  gameId: string,
  body: Buffer,
  rememberedEtag: string
): Promise<'restored' | 'conflict'> {
  const current = await store.get(restorationPointerKey(gameId), PROPS_ARCHIVE_MAX_POINTER_BYTES);
  if (!current) throw new PropsArchiveError('missing', 'no published restoration archive for this game');
  if (current.etag !== rememberedEtag) return 'conflict';
  const written = await store.putPointer(restorationPointerKey(gameId), body, { ifMatch: current.etag });
  return written === 'created' ? 'restored' : 'conflict';
}
