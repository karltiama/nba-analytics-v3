/**
 * Local proof that Props Explorer movement can be computed from one game's
 * observations in object storage. Not wired to the application.
 *
 * The live query is loadMovementHistory in lib/betting/props-explorer-serving.ts.
 * It has no ORDER BY. This archive sorts by fetched_at, then id, so two rows
 * that share a pull and a line have one winner.
 */

import { createHash } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { GetObjectCommand, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import {
  computeMovement,
  type MovementObservation,
  type PropsExplorerMovement,
} from '@/lib/betting/props-explorer-movement';

export const PROPS_MOVEMENT_ARCHIVE_FORMAT = 'props-movement-observations.v1';
export const PROPS_MOVEMENT_ARCHIVE_PREFIX = 'm9a/props-movement/v1';
/** One interactive read refuses an object larger than a single game partition. */
export const PROPS_MOVEMENT_MAX_OBJECT_BYTES = 2_000_000;
const PRODUCTION_BUCKET = 'nba-analytics-data-260029269390';

export type PropsMovementArchiveObservation = {
  id: string;
  gameId: number;
  playerId: number;
  sportsbook: string;
  propType: string;
  marketType: string;
  side: string | null;
  lineValue: string | null;
  oddsAmerican: number | null;
  oddsDecimal: string | null;
  fetchedAt: string;
};

export type PropsMovementKey = {
  gameId: number;
  playerId: number;
  sportsbook: string;
  propType: string;
  side: string | null;
  lineValue: number | null;
  oddsAmerican: number | null;
  oddsDecimal: number | null;
};

export type PropsMovementGameObject = {
  key: string;
  body: Buffer;
  sha256: string;
  observationCount: number;
  overUnderCount: number;
  otherMarketCount: number;
};

export type PropsMovementManifest = {
  format: typeof PROPS_MOVEMENT_ARCHIVE_FORMAT;
  games: Array<{
    gameId: number;
    key: string;
    sha256: string;
    observationCount: number;
    overUnderCount: number;
    otherMarketCount: number;
    bytes: number;
  }>;
};

export type PropsMovementReadStats = {
  requests: number;
  keys: string[];
  bytes: number;
  postgresQueries: 0;
};

/** Same predicates as the live movement join. */
export const PROPS_MOVEMENT_HISTORY_SQL = `SELECT s.game_id, s.player_id, k.book AS sportsbook, s.prop_type, lower(s.side) AS side,
            s.line_value::text AS line_value, s.odds_american, s.odds_decimal, s.fetched_at
       FROM unnest($1::int[], $2::int[], $3::text[], $4::text[]) AS k(game_id, player_id, book, prop_type)
       JOIN raw.player_prop_snapshots_v2 s
         ON s.game_id = k.game_id AND s.player_id = k.player_id AND s.prop_type = k.prop_type
        AND lower(trim(s.sportsbook)) = k.book
      WHERE lower(s.market_type) = 'over_under'
        AND s.line_value IS NOT NULL
      ORDER BY s.fetched_at, s.id`;

export function propsMovementGameKey(gameId: number): string {
  if (!Number.isInteger(gameId) || gameId <= 0) throw new Error('game id is not a positive integer');
  return `${PROPS_MOVEMENT_ARCHIVE_PREFIX}/game=${gameId}/observations.json.gz`;
}

export function propsMovementManifestKey(): string {
  return `${PROPS_MOVEMENT_ARCHIVE_PREFIX}/manifest.json`;
}

function sha256(body: Buffer): string {
  return createHash('sha256').update(body).digest('hex');
}

function assertIsolatedBucket(bucket: string): void {
  if (bucket === PRODUCTION_BUCKET || /amazonaws\.com|supabase/i.test(bucket)) {
    throw new Error('props movement archive refuses the production bucket');
  }
}

export function isOverUnderObservation(row: PropsMovementArchiveObservation): boolean {
  return row.marketType.trim().toLowerCase() === 'over_under' && row.lineValue != null && row.lineValue !== '';
}

export function buildGameObject(gameId: number, rows: PropsMovementArchiveObservation[]): PropsMovementGameObject {
  const own = rows.filter((row) => row.gameId === gameId);
  const sorted = [...own].sort((a, b) => a.fetchedAt.localeCompare(b.fetchedAt) || a.id.localeCompare(b.id));
  const json = Buffer.from(`${sorted.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
  const body = gzipSync(json);
  if (body.length > PROPS_MOVEMENT_MAX_OBJECT_BYTES) throw new Error('game object exceeds the interactive cap');
  const overUnderCount = sorted.filter(isOverUnderObservation).length;
  return {
    key: propsMovementGameKey(gameId),
    body,
    sha256: sha256(body),
    observationCount: sorted.length,
    overUnderCount,
    otherMarketCount: sorted.length - overUnderCount,
  };
}

export function buildManifest(games: PropsMovementGameObject[]): PropsMovementManifest {
  return {
    format: PROPS_MOVEMENT_ARCHIVE_FORMAT,
    games: games.map((game) => {
      const gameId = Number(game.key.match(/game=(\d+)/)?.[1]);
      return {
        gameId,
        key: game.key,
        sha256: game.sha256,
        observationCount: game.observationCount,
        overUnderCount: game.overUnderCount,
        otherMarketCount: game.otherMarketCount,
        bytes: game.body.length,
      };
    }),
  };
}

export function parseGameObject(body: Buffer, expectedSha256: string): PropsMovementArchiveObservation[] {
  if (body.length > PROPS_MOVEMENT_MAX_OBJECT_BYTES) throw new Error('game object exceeds the interactive cap');
  if (sha256(body) !== expectedSha256) throw new Error('game object checksum does not match the manifest');
  const text = gunzipSync(body).toString('utf8');
  const rows = text
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as PropsMovementArchiveObservation);
  for (const row of rows) {
    if (!row.id || !Number.isInteger(row.gameId) || !Number.isInteger(row.playerId) || !row.fetchedAt) {
      throw new Error('game object row is missing an identity field');
    }
  }
  return rows;
}

export function verifyManifest(manifest: PropsMovementManifest, objects: Map<string, Buffer>): void {
  if (manifest.format !== PROPS_MOVEMENT_ARCHIVE_FORMAT) throw new Error('archive format is not the movement contract');
  if (manifest.games.length === 0) throw new Error('archive manifest has no games');
  for (const game of manifest.games) {
    const body = objects.get(game.key);
    if (!body) throw new Error('archive manifest names an object that was not published');
    const rows = parseGameObject(body, game.sha256);
    const overUnder = rows.filter(isOverUnderObservation).length;
    if (rows.length !== game.observationCount || overUnder !== game.overUnderCount) {
      throw new Error('archive manifest counts do not match the object');
    }
    if (rows.some((row) => row.gameId !== game.gameId)) throw new Error('game object contains another game');
  }
}

function bookOf(value: string): string {
  return value.trim().toLowerCase();
}

export function historyForKey(
  rows: PropsMovementArchiveObservation[],
  key: Pick<PropsMovementKey, 'gameId' | 'playerId' | 'sportsbook' | 'propType'>
): MovementObservation[] {
  const book = bookOf(key.sportsbook);
  return rows
    .filter(
      (row) =>
        row.gameId === key.gameId &&
        row.playerId === key.playerId &&
        row.propType === key.propType &&
        bookOf(row.sportsbook) === book &&
        isOverUnderObservation(row)
    )
    .sort((a, b) => a.fetchedAt.localeCompare(b.fetchedAt) || a.id.localeCompare(b.id))
    .map((row) => ({
      side: row.side == null ? null : row.side.toLowerCase(),
      lineValue: row.lineValue == null ? null : Number(row.lineValue),
      oddsAmerican: row.oddsAmerican,
      oddsDecimal: row.oddsDecimal == null ? null : Number(row.oddsDecimal),
      observedAt: row.fetchedAt,
    }));
}

export function movementFromHistory(key: PropsMovementKey, history: MovementObservation[]): PropsExplorerMovement | null {
  return computeMovement(
    {
      side: key.side,
      lineValue: key.lineValue,
      oddsAmerican: key.oddsAmerican,
      oddsDecimal: key.oddsDecimal,
    },
    history
  );
}

export async function publishPropsMovementArchive(
  client: S3Client,
  bucket: string,
  games: PropsMovementGameObject[]
): Promise<{ manifestKey: string; requests: number; bytes: number }> {
  assertIsolatedBucket(bucket);
  const manifest = buildManifest(games);
  verifyManifest(manifest, new Map(games.map((game) => [game.key, game.body])));
  let bytes = 0;
  for (const game of games) {
    await client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: game.key,
        Body: game.body,
        ContentType: 'application/gzip',
      })
    );
    bytes += game.body.length;
  }
  const manifestBody = Buffer.from(`${JSON.stringify(manifest)}\n`, 'utf8');
  await client.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: propsMovementManifestKey(),
      Body: manifestBody,
      ContentType: 'application/json',
    })
  );
  return { manifestKey: propsMovementManifestKey(), requests: games.length + 1, bytes: bytes + manifestBody.length };
}

async function readObject(client: S3Client, bucket: string, key: string, stats: PropsMovementReadStats): Promise<Buffer> {
  stats.requests += 1;
  stats.keys.push(key);
  const response = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  const body = Buffer.from(await response.Body!.transformToByteArray());
  stats.bytes += body.length;
  return body;
}

export async function readPropsMovement(input: {
  client: S3Client;
  bucket: string;
  gameIds: number[];
  key: PropsMovementKey;
  manifest?: PropsMovementManifest;
}): Promise<{ movement: PropsExplorerMovement | null; stats: PropsMovementReadStats; manifest: PropsMovementManifest }> {
  assertIsolatedBucket(input.bucket);
  const stats: PropsMovementReadStats = { requests: 0, keys: [], bytes: 0, postgresQueries: 0 };
  const manifest =
    input.manifest ??
    (JSON.parse((await readObject(input.client, input.bucket, propsMovementManifestKey(), stats)).toString('utf8')) as PropsMovementManifest);
  const history: MovementObservation[] = [];
  for (const gameId of input.gameIds) {
    const listed = manifest.games.find((game) => game.gameId === gameId);
    if (!listed) throw new Error('archive manifest has no object for the requested game');
    const body = await readObject(input.client, input.bucket, listed.key, stats);
    const rows = parseGameObject(body, listed.sha256);
    history.push(...historyForKey(rows, { ...input.key, gameId }));
  }
  return { movement: movementFromHistory(input.key, history), stats, manifest };
}
