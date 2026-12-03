/**
 * Create-only S3 adapter for injury raw archives (IfNoneMatch: *).
 */
import { createHash } from 'node:crypto';
import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import type { InjuryArchiveObjectStore } from '@/lib/injuries/raw-archive-publish';

function isNotFound(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return e?.name === 'NotFound' || e?.name === 'NoSuchKey' || e?.$metadata?.httpStatusCode === 404;
}

function isPreconditionFailed(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return e?.name === 'PreconditionFailed' || e?.$metadata?.httpStatusCode === 412;
}

export function createInjuryArchiveObjectStore(input: {
  client: S3Client;
  bucket: string;
}): InjuryArchiveObjectStore {
  const { client, bucket } = input;

  async function objectExists(key: string): Promise<boolean> {
    try {
      await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
      return true;
    } catch (err) {
      if (isNotFound(err)) return false;
      throw err;
    }
  }

  async function getText(key: string): Promise<string | null> {
    try {
      const out = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      if (!out.Body) return null;
      return await out.Body.transformToString();
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async function getJson<T>(key: string): Promise<T | null> {
    const text = await getText(key);
    if (text == null) return null;
    return JSON.parse(text) as T;
  }

  async function putNdjsonCreateOnly(key: string, body: string): Promise<'written' | 'exists'> {
    try {
      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: body,
          ContentType: 'application/x-ndjson',
          IfNoneMatch: '*',
        })
      );
      return 'written';
    } catch (err) {
      if (isPreconditionFailed(err)) return 'exists';
      throw err;
    }
  }

  async function putJsonCreateOnly(key: string, body: string): Promise<'written' | 'exists'> {
    try {
      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: body,
          ContentType: 'application/json',
          IfNoneMatch: '*',
        })
      );
      return 'written';
    } catch (err) {
      if (isPreconditionFailed(err)) return 'exists';
      throw err;
    }
  }

  async function putJsonIfAbsentOrSame(
    key: string,
    body: string,
    contentSha256: string
  ): Promise<'written' | 'exists' | 'conflict'> {
    const existing = await getText(key);
    if (existing == null) {
      return putJsonCreateOnly(key, body);
    }
    const existingSha = createHash('sha256').update(existing, 'utf8').digest('hex');
    if (existingSha === contentSha256) return 'exists';
    // Compare normalized JSON when whitespace differs.
    try {
      const a = JSON.stringify(JSON.parse(existing));
      const b = JSON.stringify(JSON.parse(body));
      if (a === b) return 'exists';
    } catch {
      // fall through to conflict
    }
    return 'conflict';
  }

  return {
    objectExists,
    getJson,
    getText,
    putNdjsonCreateOnly,
    putJsonCreateOnly,
    putJsonIfAbsentOrSame,
  };
}
