import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { InMemoryAcqArchiveStore } from '@/lib/acquisition';
import { createMemoryAcqLedgerWriter } from '@/lib/acquisition/ledger-pg';
import { createMemoryLiveRateLimitStore } from '@/lib/balldontlie/live-rate-limit';
import { createMemoryGameStore, runGameStatusSync } from '@/lib/games/status-sync';
import { createAcquiringStatusSyncFetchPage } from '@/lib/games/status-sync-acquisition';

const root = path.resolve(__dirname, '../..');

function read(rel: string): string {
  return fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');
}

const S3_RESOURCE_TEMPLATE =
  'arn:aws:s3:::${var.nba_data_bucket_name}/${local.game_status_sync_raw_prefix}/source=balldontlie/league=nba/season=2026/entity=acq_games/*';

async function archiveKeysFromStatusSync(rawPrefix: string): Promise<string[]> {
  const env: Record<string, string> = {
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
  const archive = new InMemoryAcqArchiveStore();
  const now = new Date('2026-10-20T15:00:00.000Z');
  let req = 0;
  const body = JSON.stringify({
    data: [
      {
        id: 9001,
        season: 2026,
        status: 'Scheduled',
        datetime: '2026-10-20T23:30:00.000Z',
        date: '2026-10-20',
        home_team_score: 0,
        visitor_team_score: 0,
        home_team: { id: 1 },
        visitor_team: { id: 2 },
      },
    ],
    meta: { next_cursor: null, per_page: 100 },
  });
  const fetchPage = createAcquiringStatusSyncFetchPage({
    env,
    apiKey: 'test-key-not-real-0000',
    archiveStore: archive,
    ledger: createMemoryAcqLedgerWriter(),
    rawPrefix,
    fetchImpl: async () => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }),
    rateLimitStore: createMemoryLiveRateLimitStore(),
    now: () => now,
    newRequestId: () => `req-${++req}`,
    logger: { error: () => undefined },
  });
  await runGameStatusSync({
    env,
    now,
    store: createMemoryGameStore([]),
    fetchPage,
    requireAcquisition: true,
    dryRun: false,
    newId: () => 'run-1',
  });
  return [...archive.objects.keys()];
}

describe('game-status-sync terraform (13I.2 creation boundary)', () => {
  const src = read('infra/game-status-sync.tf');
  const vars = read('infra/variables.tf');

  it('create defaults false and is independent of live_ingestion_enabled', () => {
    expect(vars).toMatch(/variable "game_status_sync_create"[\s\S]*?default\s*=\s*false/);
    expect(vars).not.toMatch(
      /variable "game_status_sync_create"[\s\S]*?var\.live_ingestion_enabled/
    );
  });

  it('Lambda/IAM/archive are gated on game_status_sync_create', () => {
    expect(src).toMatch(
      /resource "aws_lambda_function" "game_status_sync"[\s\S]*?count\s*=\s*var\.game_status_sync_create \? 1 : 0/
    );
    expect(src).toMatch(
      /resource "aws_iam_role" "lambda_game_status_sync_execution"[\s\S]*?count\s*=\s*var\.game_status_sync_create \? 1 : 0/
    );
    expect(src).toMatch(/data "archive_file" "game_status_sync"[\s\S]*?count\s*=\s*var\.game_status_sync_create \? 1 : 0/);
  });

  it('schedule uses family state and defaults to not created (Option B)', () => {
    expect(src).toMatch(/variable "game_status_sync_enable_schedule"[\s\S]*?default\s*=\s*false/);
    expect(src).toMatch(/state\s*=\s*local\.game_status_sync_schedule_state/);
    expect(src).not.toMatch(/state\s*=\s*"ENABLED"/);
    expect(src).toMatch(/schedule_expression\s*=\s*var\.game_status_sync_schedule_expression/);
    expect(src).toMatch(/default\s*=\s*"rate\(15 minutes\)"/);
    expect(src).toMatch(
      /count\s*=\s*var\.game_status_sync_create && var\.game_status_sync_enable_schedule \? 1 : 0/
    );
  });

  it('live_ingestion_enabled=false cannot enable the schedule even if create is true', () => {
    const lambdaTf = read('infra/lambda.tf');
    expect(lambdaTf).toMatch(
      /game_status_sync\s*=\s*var\.live_ingestion_enabled\s*&&\s*var\.game_status_sync_execution_enabled/
    );
    expect(src).toMatch(/state\s*=\s*local\.game_status_sync_schedule_state/);
  });

  it('zips the built .package artifact and hashes the bundle JS', () => {
    expect(src).toMatch(/source_dir\s*=\s*"\$\{path\.module\}\/\.\.\/lambda\/game-status-sync\/\.package\/dist"/);
    expect(src).toMatch(/handler\s*=\s*"index\.handler"/);
    expect(src).toMatch(/source_code_hash\s*=\s*data\.archive_file\.game_status_sync\[0\]\.output_base64sha256/);
    expect(src).not.toMatch(/ignore_changes\s*=\s*\[[^\]]*source_code_hash/);
    expect(src).not.toMatch(/CODE_ONLY_NOT_BUNDLED/);
  });

  it('timeout is 90s and memory is 256MB', () => {
    expect(src).toMatch(/variable "game_status_sync_lambda_timeout"[\s\S]*?default\s*=\s*90/);
    expect(src).toMatch(/variable "game_status_sync_lambda_memory_size"[\s\S]*?default\s*=\s*256/);
  });

  it('has no SQS, Step Functions, or unrelated DynamoDB permissions', () => {
    expect(src).not.toMatch(/sqs:/i);
    expect(src).not.toMatch(/states:/i);
    expect(src).toMatch(/local\.bdl_rate_limit_iam/);
  });

  it('S3 is limited to Put/Get on the 2026 acq_games archive prefix of the status-sync role', () => {
    expect(src.match(/"s3:[A-Za-z*]+"/g)).toEqual(['"s3:PutObject"', '"s3:GetObject"']);
    expect(src).not.toMatch(/s3:\*|s3:Delete|s3:List|s3:PutObjectAcl|s3:PutBucket/);
    expect(src.match(/arn:aws:s3:::[^"]*/g)).toEqual([S3_RESOURCE_TEMPLATE]);
    const block = src.slice(src.indexOf('resource "aws_iam_role_policy" "game_status_sync_s3_archive"'));
    expect(block).toMatch(/count\s*=\s*var\.game_status_sync_create && var\.nba_data_bucket_name != "" \? 1 : 0/);
    expect(block).toMatch(/role\s*=\s*aws_iam_role\.lambda_game_status_sync_execution\[0\]\.id/);
    expect(src).toMatch(/game_status_sync_raw_prefix\s*=\s*trim\(var\.nba_raw_prefix, "\/"\)/);
  });

  it('archive env is set in the last merge so tfvars cannot drop it', () => {
    const last = src.slice(src.indexOf('# Last-merge wins.'));
    expect(last).toMatch(/NBA_DATA_BUCKET\s*=\s*var\.nba_data_bucket_name/);
    expect(last).toMatch(/NBA_RAW_PREFIX\s*=\s*local\.game_status_sync_raw_prefix/);
    expect(last).toMatch(/BDL_HTTP_TIMEOUT_MS\s*=\s*"15000"/);
  });

  it('runtime archive keys fall inside the IAM resource for slash-wrapped and plain prefixes', async () => {
    for (const configured of ['raw', '/raw/']) {
      const trimmed = configured.replace(/^\/+|\/+$/g, '');
      const resource = S3_RESOURCE_TEMPLATE.replace('${var.nba_data_bucket_name}', 'bucket').replace(
        '${local.game_status_sync_raw_prefix}',
        trimmed
      );
      const pattern = new RegExp(`^${resource.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
      const keys = await archiveKeysFromStatusSync(configured);
      expect(keys.length).toBe(1);
      for (const key of keys) expect(`arn:aws:s3:::bucket/${key}`).toMatch(pattern);
    }
  });

  it('pins STATUS_SYNC_TARGET_SEASON=2026 and does not use PINNED_ANALYTICS_SEASON', () => {
    expect(src).toMatch(/STATUS_SYNC_TARGET_SEASON\s*=\s*"2026"/);
    expect(src).not.toMatch(/PINNED_ANALYTICS_SEASON/);
    expect(src).toMatch(/BDL_RATE_LIMIT_MAX_RETRIES\s*=\s*tostring\(var\.game_status_sync_bdl_rate_limit_max_retries\)/);
    expect(read('infra/bdl-rate-limit.tf')).toMatch(/variable "game_status_sync_bdl_rate_limit_max_retries"[\s\S]*?default\s*=\s*0/);
  });

  it('inherits DB/BDL credentials from lambda_env without a second secret copy', () => {
    expect(src).toMatch(/SUPABASE_DB_URL\s*=\s*lookup\(var\.lambda_env,\s*"SUPABASE_DB_URL"/);
    expect(src).toMatch(/BALLDONTLIE_API_KEY\s*=\s*lookup\(var\.lambda_env,\s*"BALLDONTLIE_API_KEY"/);
    expect(src).toMatch(/var\.game_status_sync_lambda_env/);
  });

  it('status-sync live runtime is family-gated in the last env merge', () => {
    expect(src).toMatch(/local\.ingestion_freeze_defaults/);
    expect(src).toMatch(
      /LIVE_INGESTION_ENABLED\s*=\s*local\.family_schedule_enabled\.game_status_sync \? "1" : "0"/
    );
    expect(src).toMatch(
      /DATA_MODE\s*=\s*local\.family_schedule_enabled\.game_status_sync \? "live_api" : "replay"/
    );
    expect(src).toMatch(
      /OFFSEASON_MODE\s*=\s*local\.family_schedule_enabled\.game_status_sync \? "0" : "1"/
    );
    expect(src).toMatch(
      /CRON_DRY_RUN\s*=\s*local\.family_schedule_enabled\.game_status_sync \? "0" : "1"/
    );
    expect(src).not.toMatch(/LIVE_INGESTION_ENABLED\s*=\s*var\.live_ingestion_enabled \? "1" : "0"/);
  });

  it('scheduler recurring input is empty JSON, not the manual canary payload', () => {
    const start = src.indexOf('resource "aws_scheduler_schedule" "game_status_sync"');
    const block = src.slice(start, src.indexOf('\nresource "', start + 10));
    expect(block).toMatch(/input\s*=\s*"\{\}"/);
    expect(block).not.toContain('manualCanary');
    expect(block).not.toContain('STATUS_SYNC_MANUAL_CANARY');
  });

  it('other deployed Lambdas do not take live_ingestion_enabled into DATA_MODE', () => {
    const lambdaTf = read('infra/lambda.tf');
    const nightlyStart = lambdaTf.indexOf('resource "aws_lambda_function" "nightly_bdl_updater"');
    const nightly = lambdaTf.slice(nightlyStart, lambdaTf.indexOf('\nresource "', nightlyStart + 10));
    expect(nightly).toContain('nightly_bdl_updater');
    expect(nightly).not.toMatch(/DATA_MODE\s*=\s*local\.family_schedule_enabled/);
    expect(lambdaTf).not.toMatch(/LIVE_INGESTION_ENABLED\s*=\s*var\.live_ingestion_enabled/);
    expect(lambdaTf).toMatch(
      /enabled\s*=\s*contains\(local\.essential_ingestion_schedule_allowlist, "player_props"\) \? true : \(local\.ingestion_schedule_lock \? false : local\.family_schedule_enabled\.player_props\)/
    );
  });

  it('ops catalog names match Terraform defaults', () => {
    const ops = read('lib/ops/aws-ingestion-resources.ts');
    expect(src).toMatch(/default\s*=\s*"game-status-sync"/);
    expect(src).toMatch(/name\s*=\s*"nba-game-status-sync-schedule"/);
    expect(ops).toMatch(/OPS_LAMBDA_STATUS_SYNC \?\? 'game-status-sync'/);
    expect(ops).toMatch(/OPS_STATUS_SYNC_SCHEDULE \?\? 'nba-game-status-sync-schedule'/);
  });
});
