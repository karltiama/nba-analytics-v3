/**
 * Create the restricted publication role, publish the journal in bounded
 * batches, then remove write permission. Archive bytes are sent only by
 * historical-props-publish.ts with the assumed role.
 */

import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import {
  EXPECTED_PUBLICATION,
  EXPECTED_RESTORATION,
  OFFLINE_PUBLICATION_BUCKET,
  OFFLINE_PUBLICATION_EXTERNAL_ID,
  OFFLINE_PUBLICATION_ROLE,
  OFFLINE_PUBLICATION_ROLE_ARN,
  PUBLICATION_BACKUP_ID,
  PUBLICATION_BACKUP_SHA256,
  PUBLICATION_CANARY_GAME_ID,
  PUBLICATION_LIMITS,
  publicationBatchPolicy,
  publicationBoundaryPolicy,
  publicationReadPolicy,
} from '../../lib/historical/props-offline-publication';

const ROOT = path.join(homedir(), 'Library/Application Support/court-context-m10f');
const JOURNAL = path.join(ROOT, 'm10e-journal.jsonl');
const COMPLETION = path.join(ROOT, 'm10f-publication.jsonl');
const SUMMARY = path.join(ROOT, 'm10f-summary.json');
const CREDENTIALS = path.join(ROOT, 'sts.json');
const REPO = path.resolve(__dirname, '../..');
const PUBLISH = path.resolve(__dirname, 'historical-props-publish.ts');
const TRUST = {
  Version: '2012-10-17',
  Statement: [{
    Sid: 'OperatorAssumesPublication',
    Effect: 'Allow',
    Principal: { AWS: 'arn:aws:iam::260029269390:user/karl-dev' },
    Action: 'sts:AssumeRole',
    Condition: { StringEquals: { 'sts:ExternalId': OFFLINE_PUBLICATION_EXTERNAL_ID } },
  }],
};

type Totals = { uploadBytes: number; retrievalBytes: number; requests: number };

function priorTotals(): Totals {
  try {
    const summary = JSON.parse(readFileSync(SUMMARY, 'utf8')) as Partial<Totals>;
    return {
      uploadBytes: summary.uploadBytes ?? 0,
      retrievalBytes: summary.retrievalBytes ?? 0,
      requests: summary.requests ?? 0,
    };
  } catch {
    return { uploadBytes: 0, retrievalBytes: 0, requests: 0 };
  }
}

function waitUntilCreateAllowed(gameIds: readonly string[]): void {
  const checked = [gameIds[0], gameIds[gameIds.length - 1]].filter((gameId): gameId is string => Boolean(gameId));
  for (const gameId of checked) {
    const resource = `arn:aws:s3:::${OFFLINE_PUBLICATION_BUCKET}/historical-props/schema=props-source-restoration.v1/game=${gameId}/published.json`;
    let decision = 'missing';
    for (let attempt = 0; attempt < 12; attempt += 1) {
      decision = aws([
        'iam', 'simulate-principal-policy',
        '--policy-source-arn', OFFLINE_PUBLICATION_ROLE_ARN,
        '--action-names', 's3:PutObject',
        '--resource-arns', resource,
        '--context-entries', 'ContextKeyName=s3:if-none-match,ContextKeyValues=*,ContextKeyType=string',
        '--query', 'EvaluationResults[0].EvalDecision',
        '--output', 'text',
      ]).trim();
      if (decision === 'allowed') break;
      execFileSync('sleep', ['5']);
    }
    if (decision !== 'allowed') throw new Error(`publication policy did not allow game ${gameId}: ${decision}`);
  }
}

function aws(args: string[], env = process.env): string {
  return execFileSync('aws', args, { env, encoding: 'utf8' });
}

function writePolicy(name: string, policy: Record<string, unknown>): string {
  const file = path.join(ROOT, `${name}.json`);
  writeFileSync(file, `${JSON.stringify(policy)}\n`);
  return file;
}

function putPolicy(name: string, policy: Record<string, unknown>): void {
  const file = writePolicy(name, policy);
  aws(['iam', 'put-role-policy', '--role-name', OFFLINE_PUBLICATION_ROLE, '--policy-name', name, '--policy-document', `file://${file}`]);
}

function ensureRole(): void {
  const account = aws(['sts', 'get-caller-identity', '--query', 'Account', '--output', 'text']).trim();
  if (account !== '260029269390') throw new Error('publication role creation is in the wrong account');
  const trustFile = writePolicy('trust', TRUST);
  let existing = '';
  try {
    existing = aws(['iam', 'get-role', '--role-name', OFFLINE_PUBLICATION_ROLE, '--output', 'json']);
  } catch {
    existing = '';
  }
  if (existing) {
    const trust = JSON.parse(existing) as { Role?: { AssumeRolePolicyDocument?: unknown } };
    const document = typeof trust.Role?.AssumeRolePolicyDocument === 'string'
      ? JSON.parse(decodeURIComponent(trust.Role.AssumeRolePolicyDocument)) as { Statement?: Array<{ Condition?: { StringEquals?: { 'sts:ExternalId'?: string } } }> }
      : trust.Role?.AssumeRolePolicyDocument as { Statement?: Array<{ Condition?: { StringEquals?: { 'sts:ExternalId'?: string } } }> };
    const externalId = document?.Statement?.[0]?.Condition?.StringEquals?.['sts:ExternalId'];
    if (externalId !== OFFLINE_PUBLICATION_EXTERNAL_ID) throw new Error('publication role already exists with a different trust policy');
    return;
  }
  aws(['iam', 'create-role', '--role-name', OFFLINE_PUBLICATION_ROLE, '--assume-role-policy-document', `file://${trustFile}`, '--description', 'Temporary M10F offline restoration publication. Outside Terraform.', '--max-session-duration', '3600']);
}

function assume(roleArn: string, session: string, externalId: string): { accessKeyId: string; secretAccessKey: string; sessionToken: string } {
  let last = 'assume-role failed';
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const out = aws(['sts', 'assume-role', '--role-arn', roleArn, '--role-session-name', session, '--external-id', externalId, '--duration-seconds', '3600', '--output', 'json']);
      const parsed = JSON.parse(out) as { Credentials?: { AccessKeyId?: string; SecretAccessKey?: string; SessionToken?: string } };
      const accessKeyId = parsed.Credentials?.AccessKeyId;
      const secretAccessKey = parsed.Credentials?.SecretAccessKey;
      const sessionToken = parsed.Credentials?.SessionToken;
      if (!accessKeyId || !secretAccessKey || !sessionToken) throw new Error('assume-role did not return a temporary session');
      return { accessKeyId, secretAccessKey, sessionToken };
    } catch (error) {
      last = error instanceof Error ? error.message : last;
      execFileSync('sleep', ['3']);
    }
  }
  throw new Error(last);
}

function writeCredentials(creds: { accessKeyId: string; secretAccessKey: string; sessionToken: string }): void {
  writeFileSync(CREDENTIALS, `${JSON.stringify({ Credentials: { AccessKeyId: creds.accessKeyId, SecretAccessKey: creds.secretAccessKey, SessionToken: creds.sessionToken } })}\n`, { mode: 0o600 });
  chmodSync(CREDENTIALS, 0o600);
}

function deleteCredentials(): void {
  rmSync(CREDENTIALS, { force: true });
}

function publisher(args: string[], creds: { accessKeyId: string; secretAccessKey: string; sessionToken: string }): string {
  writeCredentials(creds);
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith('AWS_')) env[key] = value;
  }
  env.AWS_ACCESS_KEY_ID = creds.accessKeyId;
  env.AWS_SECRET_ACCESS_KEY = creds.secretAccessKey;
  env.AWS_SESSION_TOKEN = creds.sessionToken;
  env.AWS_DEFAULT_REGION = 'us-east-1';
  env.AWS_REGION = 'us-east-1';
  try {
    return execFileSync('npx', ['tsx', PUBLISH, ...args], { cwd: REPO, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  } catch (error) {
    const stdout = (error as { stdout?: Buffer | string }).stdout;
    const text = Buffer.isBuffer(stdout) ? stdout.toString('utf8') : String(stdout ?? '');
    const wrapped = new Error(error instanceof Error ? error.message : 'publisher failed');
    (wrapped as Error & { stdout: string }).stdout = text;
    throw wrapped;
  } finally {
    deleteCredentials();
  }
}

function completionIds(): string[] {
  try {
    return readFileSync(COMPLETION, 'utf8').split('\n').filter(Boolean).map((line) => (JSON.parse(line) as { gameId: string; objectKey?: string }).gameId);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

function firstObjectKey(): string {
  const line = readFileSync(COMPLETION, 'utf8').split('\n').find(Boolean);
  if (!line) throw new Error('negative probe has no published object');
  const key = (JSON.parse(line) as { objectKey?: string }).objectKey;
  if (!key || key.includes(`game=${PUBLICATION_CANARY_GAME_ID}/`)) throw new Error('negative probe key is not a new publication');
  return key;
}

function add(left: Totals, right: Partial<Totals>): Totals {
  return {
    uploadBytes: left.uploadBytes + (right.uploadBytes ?? 0),
    retrievalBytes: left.retrievalBytes + (right.retrievalBytes ?? 0),
    requests: left.requests + (right.requests ?? 0),
  };
}

function revoke(previous: { accessKeyId: string; secretAccessKey: string; sessionToken: string } | null, totals: Totals): Totals {
  putPolicy('publication-batch', publicationReadPolicy());
  execFileSync('sleep', ['5']);
  let next = totals;
  if (previous && completionIds().length > 0) {
    const probed = JSON.parse(publisher(['--probe-key', firstObjectKey(), '--credentials', CREDENTIALS], previous).trim().split('\n').at(-1) ?? '{}') as Partial<Totals> & { probe?: string };
    if (probed.probe !== 'denied') throw new Error('the previous publication session can still write');
    next = add(next, probed);
  }
  const fresh = assume(OFFLINE_PUBLICATION_ROLE_ARN, 'm10f-revoked', OFFLINE_PUBLICATION_EXTERNAL_ID);
  if (completionIds().length > 0) {
    const probed = JSON.parse(publisher(['--probe-key', firstObjectKey(), '--credentials', CREDENTIALS], fresh).trim().split('\n').at(-1) ?? '{}') as Partial<Totals> & { probe?: string };
    if (probed.probe !== 'denied') throw new Error('a new publication session can still write');
    next = add(next, probed);
  }
  return next;
}

function main(): void {
  mkdirSync(ROOT, { recursive: true });
  execFileSync('sh', [path.resolve(__dirname, '../storage-it.sh'), 'start'], { stdio: 'inherit' });
  let totals: Totals = priorTotals();
  let previous: { accessKeyId: string; secretAccessKey: string; sessionToken: string } | null = null;
  let failed: string | null = null;
  try {
    ensureRole();
    putPolicy('publication-boundary', publicationBoundaryPolicy());
    for (let batch = 1; batch <= 30; batch += 1) {
      const preview = JSON.parse(execFileSync('npx', ['tsx', PUBLISH, '--check', '--journal', JOURNAL, '--completion', COMPLETION], { cwd: REPO, encoding: 'utf8' })) as { next: Array<{ gameId: string; compressedBytes: number }> };
      if (preview.next.length === 0) break;
      if (preview.next.length > PUBLICATION_LIMITS.maxGamesPerBatch) throw new Error('publication batch exceeds ten games');
      if (preview.next.some((game) => game.gameId === PUBLICATION_CANARY_GAME_ID)) throw new Error('publication batch includes the canary');
      const estimatedUpload = preview.next.reduce((sum, game) => sum + game.compressedBytes + 4096, 0);
      const estimatedRequests = preview.next.length * 7;
      const estimatedRetrieval = preview.next.reduce((sum, game) => sum + game.compressedBytes * 2 + 8192, 0);
      if (
        totals.uploadBytes + estimatedUpload > PUBLICATION_LIMITS.maxUploadBytes
        || totals.requests + estimatedRequests + 6 > PUBLICATION_LIMITS.maxRequests
        || totals.retrievalBytes + estimatedRetrieval + 300_000 > PUBLICATION_LIMITS.maxRetrievalBytes
      ) {
        throw new Error('publication budget cannot hold the next batch');
      }
      putPolicy('publication-batch', publicationBatchPolicy(preview.next.map((game) => game.gameId)));
      waitUntilCreateAllowed(preview.next.map((game) => game.gameId));
      const creds = assume(OFFLINE_PUBLICATION_ROLE_ARN, `m10f-batch-${batch}`, OFFLINE_PUBLICATION_EXTERNAL_ID);
      let output = '';
      try {
        output = publisher([
          '--execute',
          '--journal', JOURNAL,
          '--completion', COMPLETION,
          '--credentials', CREDENTIALS,
          '--max-upload', String(PUBLICATION_LIMITS.maxUploadBytes - totals.uploadBytes),
          '--max-requests', String(PUBLICATION_LIMITS.maxRequests - totals.requests - 6),
          '--max-retrieval', String(PUBLICATION_LIMITS.maxRetrievalBytes - totals.retrievalBytes - 300_000),
        ], creds);
      } catch (error) {
        output = (error as { stdout?: string }).stdout ?? '';
        previous = creds;
        try {
          totals = add(totals, JSON.parse(output.trim().split('\n').at(-1) || '{}') as Partial<Totals>);
        } catch {
          // The failed batch did not emit a budget line.
        }
        throw error;
      }
      const summary = JSON.parse(output.trim().split('\n').at(-1) ?? '{}') as Partial<Totals> & { published?: string[] };
      totals = add(totals, summary);
      previous = creds;
      if ((summary.published?.length ?? 0) !== preview.next.length) throw new Error('publication batch did not finish every approved game');
    }
    const canaryCreds = assume('arn:aws:iam::260029269390:role/court-context-props-archive-canary', 'm10f-canary-read', 'm10c2-game-21717922');
    const canary = JSON.parse(publisher(['--verify-canary', '--credentials', CREDENTIALS], canaryCreds).trim().split('\n').at(-1) ?? '{}') as Partial<Totals>;
    totals = add(totals, canary);
  } catch (error) {
    failed = error instanceof Error ? error.message : 'publication run failed';
  } finally {
    try {
      totals = revoke(previous, totals);
    } catch (error) {
      failed = `${failed ?? ''} ${error instanceof Error ? error.message : 'revoke failed'}`.trim();
    }
    deleteCredentials();
    execFileSync('sh', [path.resolve(__dirname, '../storage-it.sh'), 'stop'], { stdio: 'inherit' });
  }
  const records = completionIds();
  writeFileSync(SUMMARY, `${JSON.stringify({
    backupId: PUBLICATION_BACKUP_ID,
    backupSha256: PUBLICATION_BACKUP_SHA256,
    bucket: OFFLINE_PUBLICATION_BUCKET,
    publishedGames: records.length,
    expectedGames: EXPECTED_PUBLICATION.games,
    expectedRestorationGames: EXPECTED_RESTORATION.games,
    uploadBytes: totals.uploadBytes,
    retrievalBytes: totals.retrievalBytes,
    requests: totals.requests,
    failed,
  }, null, 2)}\n`);
  if (failed || records.length !== EXPECTED_PUBLICATION.games) {
    process.stderr.write(`${failed ?? 'publication did not complete 235 games'}\n`);
    process.exitCode = 1;
  }
}

main();
