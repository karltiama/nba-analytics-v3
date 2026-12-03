/**
 * Create-only cold archive of props control rows before expiration.
 * Plan mode must not call publish. Execute publishes then verifies readback.
 */
import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { ControlRun } from '@/lib/historical/props-control-retention';
import {
  PROPS_CONTROL_COLD_PREFIX,
  PROPS_CONTROL_RETENTION_BUCKET,
} from '@/lib/historical/props-control-retention-production';

export const PROPS_CONTROL_COLD_SCHEMA = 'props-control-cold.v1' as const;
export const PROPS_CONTROL_COLD_MAX_BYTES = 256 * 1024;

export type PropsControlColdRecord = {
  schema: typeof PROPS_CONTROL_COLD_SCHEMA;
  pullRunId: string;
  gameId: string;
  status: string;
  archiveStatus: string;
  archiveKey: string | null;
  completedAt: string | null;
  archivedAt: string;
  sha256: string;
};

export function propsControlColdKey(run: ControlRun): string {
  return `${PROPS_CONTROL_COLD_PREFIX}game=${run.gameId}/pull=${run.pullRunId}.json.gz`;
}

export function buildPropsControlColdRecord(run: ControlRun, archivedAt = new Date().toISOString()): PropsControlColdRecord {
  const base = {
    schema: PROPS_CONTROL_COLD_SCHEMA,
    pullRunId: run.pullRunId,
    gameId: run.gameId,
    status: run.status,
    archiveStatus: run.archiveStatus,
    archiveKey: run.archiveKey,
    completedAt: run.completedAt,
    archivedAt,
  };
  const sha256 = createHash('sha256').update(JSON.stringify(base)).digest('hex');
  return { ...base, sha256 };
}

export function encodePropsControlColdRecord(record: PropsControlColdRecord): Buffer {
  return gzipSync(Buffer.from(`${JSON.stringify(record)}\n`, 'utf8'));
}

export function decodePropsControlColdRecord(body: Buffer): PropsControlColdRecord {
  const text = gunzipSync(body).toString('utf8').trim().split('\n')[0] ?? '';
  const parsed = JSON.parse(text) as PropsControlColdRecord;
  if (parsed.schema !== PROPS_CONTROL_COLD_SCHEMA) throw new Error('props control cold schema is unsupported');
  return parsed;
}

export type PropsControlColdStore = {
  putIfAbsent(key: string, body: Buffer, contentType: string): Promise<'created' | 'exists'>;
  get(key: string, maxBytes: number): Promise<Buffer | null>;
};

export function s3PropsControlColdStore(client: S3Client, bucket = PROPS_CONTROL_RETENTION_BUCKET): PropsControlColdStore {
  if (bucket !== PROPS_CONTROL_RETENTION_BUCKET) throw new Error('props control cold store refuses a different bucket');
  return {
    async putIfAbsent(key, body, contentType) {
      if (!key.startsWith(PROPS_CONTROL_COLD_PREFIX)) throw new Error('props control cold key is outside the cold prefix');
      try {
        await client.send(new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: body,
          ContentType: contentType,
          ContentEncoding: 'gzip',
          IfNoneMatch: '*',
        }));
        return 'created';
      } catch (err) {
        const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
        const name = err instanceof Error ? err.name : '';
        if (status === 412 || status === 409 || name === 'PreconditionFailed' || name === 'ConditionalRequestConflict') {
          return 'exists';
        }
        throw err;
      }
    },
    async get(key, maxBytes) {
      if (!key.startsWith(PROPS_CONTROL_COLD_PREFIX)) throw new Error('props control cold key is outside the cold prefix');
      try {
        const out = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        if (!out.Body) return null;
        if (out.ContentLength != null && out.ContentLength > maxBytes) throw new Error('props control cold object exceeds the cap');
        const body = Buffer.from(await out.Body.transformToByteArray());
        if (body.length > maxBytes) throw new Error('props control cold object exceeds the cap');
        return body;
      } catch (err) {
        const name = err instanceof Error ? err.name : '';
        const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
        if (status === 404 || name === 'NoSuchKey' || name === 'NotFound') return null;
        throw err;
      }
    },
  };
}

export async function publishPropsControlMetadata(
  store: PropsControlColdStore,
  runs: readonly ControlRun[],
): Promise<{
  keys: string[];
  created: number;
  existed: number;
  evidence: Array<{ pullRunId: string; gameId: string; key: string; sha256: string }>;
}> {
  const keys: string[] = [];
  const evidence: Array<{ pullRunId: string; gameId: string; key: string; sha256: string }> = [];
  let created = 0;
  let existed = 0;
  for (const run of runs) {
    const record = buildPropsControlColdRecord(run);
    const body = encodePropsControlColdRecord(record);
    if (body.length > PROPS_CONTROL_COLD_MAX_BYTES) throw new Error('props control cold object exceeds the cap');
    const key = propsControlColdKey(run);
    const put = await store.putIfAbsent(key, body, 'application/gzip');
    if (put === 'created') created += 1;
    else existed += 1;
    const read = await store.get(key, PROPS_CONTROL_COLD_MAX_BYTES);
    if (!read) throw new Error('props control cold readback missing');
    const decoded = decodePropsControlColdRecord(read);
    if (decoded.pullRunId !== run.pullRunId || decoded.gameId !== run.gameId) {
      throw new Error('props control cold readback identity mismatch');
    }
    if (put === 'created' && decoded.sha256 !== record.sha256) {
      throw new Error('props control cold readback checksum mismatch');
    }
    // Existing create-only objects keep their original checksum evidence.
    const sha256 = put === 'created' ? record.sha256 : decoded.sha256;
    if (!sha256 || !/^[0-9a-f]{64}$/.test(sha256)) throw new Error('props control cold checksum missing');
    keys.push(key);
    evidence.push({ pullRunId: run.pullRunId, gameId: run.gameId, key, sha256 });
  }
  return { keys, created, existed, evidence };
}
