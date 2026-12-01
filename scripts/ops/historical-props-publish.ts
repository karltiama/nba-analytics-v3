/**
 * Publish one manifest batch with credentials that already belong to
 * court-context-props-offline-publication. This process does not call IAM
 * and does not open a database connection.
 *
 *   npx tsx scripts/ops/historical-props-publish.ts --check --journal <file>
 *   npx tsx scripts/ops/historical-props-publish.ts --execute --journal <file> --completion <file> --credentials <file> --max-upload <n> --max-requests <n> --max-retrieval <n>
 *   npx tsx scripts/ops/historical-props-publish.ts --probe-key <key> --credentials <file>
 *   npx tsx scripts/ops/historical-props-publish.ts --verify-canary --credentials <file>
 */

import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { createStorageItS3Client, loadStorageItEnv } from '../../lib/acquisition/storage-it';
import { PropsArchiveError } from '../../lib/historical/props-observation-archive';
import {
  OFFLINE_PUBLICATION_BUCKET,
  PUBLICATION_CANARY_CHECKSUM,
  PUBLICATION_CANARY_GAME_ID,
  assertPublicationIdentity,
  assertPublicationManifest,
  classifyS3Failure,
  createPublicationBudget,
  nextPublicationBatch,
  parseOfflineJournal,
  provenanceKey,
  publishVerifiedGame,
  type GetOutcome,
  type PublicationStore,
  type PutOutcome,
} from '../../lib/historical/props-offline-publication';
import { restorationPointerKey } from '../../lib/historical/props-source-archive';
import type { RestorationPointer } from '../../lib/historical/props-source-archive';

let reportedBudget = { uploadBytes: 0, retrievalBytes: 0, requests: 0 };
let transportRetries = { uploadBytes: 0, requests: 0 };

const CANARY_OBJECT_VERSION = 'tZaWxFde7NspWss9jrHVHOkcqr2bB3kr';
const CANARY_POINTER_VERSION = 'F3hMui2hC6hYhXujPXSgKE4.UjcZUacr';
const CANARY_OBJECT_SHA = 'cfde2c698cbf48115584865d4bf02bd1fa020a9bc804f8bcdfa315548fd6f178';

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function requiredArg(name: string): string {
  const value = arg(name);
  if (!value) throw new Error(`missing ${name}`);
  return value;
}

function redact(value: string): string {
  return value
    .replace(/postgres(?:ql)?:\/\/\S+/gi, '[redacted]')
    .replace(/ASIA[A-Z0-9]{16}/g, '[redacted]')
    .replace(/[A-Za-z0-9/+=]{40,}/g, '[redacted]');
}

function credentialsFrom(file: string): { accessKeyId: string; secretAccessKey: string; sessionToken: string } {
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as { Credentials?: { AccessKeyId?: string; SecretAccessKey?: string; SessionToken?: string } };
  const accessKeyId = parsed.Credentials?.AccessKeyId;
  const secretAccessKey = parsed.Credentials?.SecretAccessKey;
  const sessionToken = parsed.Credentials?.SessionToken;
  if (!accessKeyId || !secretAccessKey || !sessionToken) throw new Error('publication credentials are not a temporary session');
  return { accessKeyId, secretAccessKey, sessionToken };
}

function roleEnv(creds: { accessKeyId: string; secretAccessKey: string; sessionToken: string }): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith('AWS_')) env[key] = value;
  }
  env.AWS_ACCESS_KEY_ID = creds.accessKeyId;
  env.AWS_SECRET_ACCESS_KEY = creds.secretAccessKey;
  env.AWS_SESSION_TOKEN = creds.sessionToken;
  env.AWS_DEFAULT_REGION = 'us-east-1';
  env.AWS_REGION = 'us-east-1';
  return env;
}

function callerArn(creds: { accessKeyId: string; secretAccessKey: string; sessionToken: string }): string {
  const identity = execFileSync('aws', ['sts', 'get-caller-identity', '--output', 'json'], { env: roleEnv(creds), encoding: 'utf8' });
  return (JSON.parse(identity) as { Arn?: string }).Arn ?? '';
}

function clientFor(creds: { accessKeyId: string; secretAccessKey: string; sessionToken: string }): S3Client {
  return new S3Client({ region: 'us-east-1', maxAttempts: 1, credentials: creds });
}

function metadata(err: unknown): { status?: number; name: string; requestId?: string } {
  const named = err as { name?: string; $metadata?: { httpStatusCode?: number; requestId?: string } };
  return { status: named.$metadata?.httpStatusCode, name: named.name ?? '', requestId: named.$metadata?.requestId };
}

function productionStore(client: S3Client, allowlist: ReadonlySet<string>): PublicationStore {
  const guard = (key: string): void => {
    const match = /^historical-props\/schema=props-source-restoration\.v1\/game=([0-9]+)\/(?:objects\/[0-9a-f]{64}\.json\.gz|published\.json|provenance\.json)$/.exec(key);
    if (!match || match[1] === PUBLICATION_CANARY_GAME_ID || !allowlist.has(match[1] ?? '')) {
      throw new PropsArchiveError('not_covered', 'publication key is outside the approved batch');
    }
  };
  return {
    async putCreateOnly(key, body, contentType): Promise<PutOutcome> {
      guard(key);
      let deniedId = 'unknown';
      for (let attempt = 0; attempt < 12; attempt += 1) {
        try {
          const out = await client.send(new PutObjectCommand({
            Bucket: OFFLINE_PUBLICATION_BUCKET,
            Key: key,
            Body: body,
            ContentType: contentType,
            IfNoneMatch: '*',
            ChecksumAlgorithm: 'SHA256',
          }));
          return { kind: 'created', httpStatus: out.$metadata.httpStatusCode ?? 200, versionId: out.VersionId ?? null, etag: out.ETag ?? null };
        } catch (err) {
          const meta = metadata(err);
          const kind = classifyS3Failure(meta.status, meta.name);
          if (kind === 'conflict-409') return { kind: 'conflict-409', httpStatus: 409 };
          if (kind === 'precondition-412') return { kind: 'precondition-412', httpStatus: 412 };
          if (kind !== 'denied' || attempt === 11) {
            if (kind === 'denied') throw new PropsArchiveError('not_covered', `publication write was denied request ${meta.requestId ?? deniedId}`);
            throw err;
          }
          deniedId = meta.requestId ?? deniedId;
          transportRetries.requests += 1;
          transportRetries.uploadBytes += body.length;
          await new Promise((resolve) => setTimeout(resolve, 5000));
        }
      }
      throw new PropsArchiveError('not_covered', `publication write was denied request ${deniedId}`);
    },
    async getObject(key, maxBytes): Promise<GetOutcome> {
      guard(key);
      let deniedId = 'unknown';
      for (let attempt = 0; attempt < 12; attempt += 1) {
        try {
          const out = await client.send(new GetObjectCommand({ Bucket: OFFLINE_PUBLICATION_BUCKET, Key: key }));
          if (!out.Body) throw new PropsArchiveError('missing', 'publication object is absent');
          if (out.ContentLength != null && out.ContentLength > maxBytes) {
            throw new PropsArchiveError('too_large', 'publication object exceeds the reserved read');
          }
          const body = Buffer.from(await out.Body.transformToByteArray());
          if (body.length > maxBytes) throw new PropsArchiveError('too_large', 'publication object exceeds the reserved read');
          return { body, httpStatus: out.$metadata.httpStatusCode ?? 200, versionId: out.VersionId ?? null, etag: out.ETag ?? null };
        } catch (err) {
          if (err instanceof PropsArchiveError) throw err;
          const meta = metadata(err);
          const kind = classifyS3Failure(meta.status, meta.name);
          if (kind === 'absent') throw new PropsArchiveError('missing', 'publication object is absent');
          if (kind !== 'denied' || attempt === 11) {
            if (kind === 'denied') throw new PropsArchiveError('not_covered', `publication read was denied and does not prove the object is absent key ${key} request ${meta.requestId ?? deniedId}`);
            throw err;
          }
          deniedId = meta.requestId ?? deniedId;
          transportRetries.requests += 1;
          await new Promise((resolve) => setTimeout(resolve, 5000));
        }
      }
      throw new PropsArchiveError('not_covered', `publication read was denied and does not prove the object is absent request ${deniedId}`);
    },
  };
}

async function isolatedBody(pointerKey: string): Promise<{ pointer: RestorationPointer; body: Buffer }> {
  const envFile = path.join(homedir(), 'Library/Application Support/court-context-storage-it/storage-it.env');
  const config = loadStorageItEnv(envFile);
  const client = createStorageItS3Client(config);
  return readIsolated(client, config.s3Bucket, pointerKey);
}

async function readIsolated(client: S3Client, bucket: string, pointerKey: string): Promise<{ pointer: RestorationPointer; body: Buffer }> {
  const pointerOut = await client.send(new GetObjectCommand({ Bucket: bucket, Key: pointerKey }));
  if (!pointerOut.Body) throw new PropsArchiveError('missing', 'isolated restoration pointer is absent');
  const pointer = JSON.parse(Buffer.from(await pointerOut.Body.transformToByteArray()).toString('utf8')) as RestorationPointer;
  if (!pointer.objectKey.startsWith(`historical-props/schema=props-source-restoration.v1/game=${pointer.gameId}/objects/`)) {
    throw new PropsArchiveError('conflict', 'isolated pointer names another object');
  }
  const objectOut = await client.send(new GetObjectCommand({ Bucket: bucket, Key: pointer.objectKey }));
  if (!objectOut.Body) throw new PropsArchiveError('missing', 'isolated restoration object is absent');
  return { pointer, body: Buffer.from(await objectOut.Body.transformToByteArray()) };
}

async function execute(): Promise<void> {
  const journalPath = requiredArg('--journal');
  const completionPath = requiredArg('--completion');
  const credentialsPath = requiredArg('--credentials');
  const limits = {
    maxUploadBytes: Number(requiredArg('--max-upload')),
    maxRequests: Number(requiredArg('--max-requests')),
    maxRetrievalBytes: Number(requiredArg('--max-retrieval')),
  };
  const entries = assertPublicationManifest(parseOfflineJournal(readFileSync(journalPath, 'utf8')));
  const completed = new Set(parseCompleted(completionPath));
  const batch = nextPublicationBatch(entries, completed);
  if (batch.length === 0) {
    process.stdout.write(`${JSON.stringify({ done: true, completed: completed.size })}\n`);
    return;
  }
  const creds = credentialsFrom(credentialsPath);
  assertPublicationIdentity(callerArn(creds));
  const allowlist = new Set(batch.map((entry) => entry.gameId));
  const store = productionStore(clientFor(creds), allowlist);
  const budget = createPublicationBudget(limits);
  mkdirSync(path.dirname(completionPath), { recursive: true });
  const published: string[] = [];
  for (const entry of batch) {
    const isolated = await isolatedBody(restorationPointerKey(entry.gameId));
    if (isolated.pointer.gameId !== entry.gameId || isolated.pointer.checksum !== entry.checksum || isolated.pointer.coverageComplete !== false) {
      throw new PropsArchiveError('conflict', `isolated pointer differs from the journal for game ${entry.gameId}`);
    }
    try {
      const record = await publishVerifiedGame({ entry, body: isolated.body, store, budget, allowlist });
      appendFileSync(completionPath, `${JSON.stringify(record)}\n`);
      published.push(entry.gameId);
    } finally {
      reportedBudget = {
        uploadBytes: budget.uploadBytes + transportRetries.uploadBytes,
        retrievalBytes: budget.retrievalBytes,
        requests: budget.requests + transportRetries.requests,
      };
    }
  }
  process.stdout.write(`${JSON.stringify({
    done: false,
    published,
    uploadBytes: budget.uploadBytes,
    retrievalBytes: budget.retrievalBytes,
    requests: budget.requests,
  })}\n`);
}

function parseCompleted(file: string): string[] {
  try {
    return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => (JSON.parse(line) as { gameId: string }).gameId);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return [];
    throw err;
  }
}

async function probe(): Promise<void> {
  const key = requiredArg('--probe-key');
  const creds = credentialsFrom(requiredArg('--credentials'));
  const arn = callerArn(creds);
  if (!arn.startsWith('arn:aws:sts::260029269390:assumed-role/court-context-props-offline-publication/')) {
    throw new Error('negative probe requires the publication role');
  }
  const body = Buffer.from('denied-probe\n');
  try {
    await clientFor(creds).send(new PutObjectCommand({
      Bucket: OFFLINE_PUBLICATION_BUCKET,
      Key: key,
      Body: body,
      ContentType: 'text/plain',
      IfNoneMatch: '*',
    }));
    throw new Error('negative probe wrote an object');
  } catch (err) {
    if (err instanceof Error && err.message === 'negative probe wrote an object') throw err;
    const meta = metadata(err);
    const kind = classifyS3Failure(meta.status, meta.name);
    process.stdout.write(`${JSON.stringify({ probe: kind, httpStatus: meta.status ?? null, requestId: meta.requestId ?? null, uploadBytes: body.length, requests: 1 })}\n`);
    if (kind !== 'denied') throw new Error(`negative probe was ${kind} instead of denied`);
  }
}

async function verifyCanary(): Promise<void> {
  const creds = credentialsFrom(requiredArg('--credentials'));
  const arn = callerArn(creds);
  if (!arn.startsWith('arn:aws:sts::260029269390:assumed-role/court-context-props-archive-canary/')) {
    throw new Error('canary verification requires the canary role');
  }
  const client = clientFor(creds);
  const pointerKey = restorationPointerKey(PUBLICATION_CANARY_GAME_ID);
  const pointerOut = await client.send(new GetObjectCommand({ Bucket: OFFLINE_PUBLICATION_BUCKET, Key: pointerKey }));
  const pointerBody = Buffer.from(await pointerOut.Body!.transformToByteArray());
  const pointer = JSON.parse(pointerBody.toString('utf8')) as RestorationPointer;
  if (pointer.checksum !== PUBLICATION_CANARY_CHECKSUM || pointer.objectSha256 !== CANARY_OBJECT_SHA || pointer.gameId !== PUBLICATION_CANARY_GAME_ID) {
    throw new Error('canary pointer changed');
  }
  if (pointerOut.VersionId !== CANARY_POINTER_VERSION) throw new Error('canary pointer version changed');
  const objectOut = await client.send(new GetObjectCommand({ Bucket: OFFLINE_PUBLICATION_BUCKET, Key: pointer.objectKey }));
  if (objectOut.VersionId !== CANARY_OBJECT_VERSION) throw new Error('canary object version changed');
  const objectBody = Buffer.from(await objectOut.Body!.transformToByteArray());
  process.stdout.write(`${JSON.stringify({
    canary: PUBLICATION_CANARY_GAME_ID,
    pointerVersion: pointerOut.VersionId,
    objectVersion: objectOut.VersionId,
    pointerBytes: pointerBody.length,
    objectBytes: objectBody.length,
    checksum: pointer.checksum,
    requests: 2,
  })}\n`);
}

async function check(): Promise<void> {
  const entries = assertPublicationManifest(parseOfflineJournal(readFileSync(requiredArg('--journal'), 'utf8')));
  const batch = nextPublicationBatch(entries, new Set(parseCompleted(arg('--completion') ?? '/dev/null')));
  process.stdout.write(`${JSON.stringify({
    games: entries.length,
    next: batch.map((entry) => ({ gameId: entry.gameId, population: entry.population, compressedBytes: entry.compressedBytes })),
    provenanceKey: batch[0] ? provenanceKey(batch[0].gameId) : null,
  })}\n`);
}

async function main(): Promise<void> {
  if (process.argv.includes('--check')) return check();
  if (process.argv.includes('--probe-key')) return probe();
  if (process.argv.includes('--verify-canary')) return verifyCanary();
  if (process.argv.includes('--execute')) return execute();
  throw new Error('publication command requires --check, --execute, --probe-key, or --verify-canary');
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : 'publication failed';
  process.stdout.write(`${JSON.stringify({ failed: redact(message), ...reportedBudget })}\n`);
  process.stderr.write(`${redact(message)}\n`);
  process.exitCode = 1;
});
