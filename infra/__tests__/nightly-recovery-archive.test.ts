import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildAcquisitionKey, buildEnvelope, encodeBody } from '@/lib/acquisition';

const root = path.resolve(__dirname, '../..');
const src = fs.readFileSync(path.join(root, 'infra/lambda.tf'), 'utf8').replace(/\r\n/g, '\n');
const durability = fs.readFileSync(path.join(root, 'infra/archive-durability.tf'), 'utf8').replace(/\r\n/g, '\n');

const GAMES_ARN =
  'arn:aws:s3:::${var.nba_data_bucket_name}/raw/source=balldontlie/league=nba/season=2026/entity=acq_games/*';
const STATS_ARN =
  'arn:aws:s3:::${var.nba_data_bucket_name}/raw/source=balldontlie/league=nba/season=2026/entity=acq_stats/*';

function nightlyResource(): string {
  return src.slice(
    src.indexOf('resource "aws_lambda_function" "nightly_bdl_updater"'),
    src.indexOf('resource "aws_iam_role_policy" "nightly_bdl_recovery_archive"')
  );
}

function archivePolicy(): string {
  return src.slice(
    src.indexOf('resource "aws_iam_role_policy" "nightly_bdl_recovery_archive"'),
    src.indexOf('resource "aws_iam_role_policy" "nightly_bdl_storage_admission"')
  );
}

function recoveryKey(family: 'games' | 'stats'): string {
  const body = new TextEncoder().encode(JSON.stringify({ data: [] }));
  const envelope = buildEnvelope({
    collector: { name: 'nightly-bdl-updater', version: 'bounded-recovery.v1' },
    provider: 'balldontlie',
    league: 'nba',
    endpoint_family: family,
    capture: {
      request: {
        method: 'GET',
        base_url: 'https://api.balldontlie.io',
        path: `/v1/${family}`,
        params: [['seasons[]', '2026']],
        redacted_param_names: [],
      },
      times: {
        request_started_at: '2026-11-14T05:00:00.000Z',
        response_received_at: '2026-11-14T05:00:01.000Z',
        body_completed_at: '2026-11-14T05:00:01.100Z',
      },
      response: {
        http_status: 200,
        headers: {},
        content_encoding_received: null,
        ...encodeBody(body),
      },
      transport_error: null,
    },
    page_index: 0,
    cursor_in: null,
    identity: { request_id: 'req-recovery-1', pull_run_id: 'recovery-run-1', attempt: 1 },
    scope: {
      kind: 'query',
      scope_id: 'abcd1234',
      season: 2026,
      season_type_requested: 'regular',
      date_window_et: ['2026-11-13', '2026-11-13'],
    },
  });
  return buildAcquisitionKey(envelope);
}

describe('nightly recovery archive configuration', () => {
  const resource = nightlyResource();
  const policy = archivePolicy();

  it('sets the existing bucket after the shared environment map', () => {
    const env = resource.slice(resource.indexOf('environment {'));
    expect(env.indexOf('var.lambda_env')).toBeLessThan(env.indexOf('NBA_DATA_BUCKET'));
    expect(env).toMatch(/NBA_DATA_BUCKET\s*=\s*var\.nba_data_bucket_name/);
    expect(env.indexOf('var.lambda_env')).toBeLessThan(env.indexOf('AUTOMATIC_STATISTICAL_RECONCILIATION'));
    expect(env).toMatch(/AUTOMATIC_STATISTICAL_RECONCILIATION\s*=\s*"0"/);
    expect(env).toMatch(/SUPABASE_DB_URL\s*=\s*local\.nightly_database_url/);
    expect(env.indexOf('var.lambda_env')).toBeLessThan(env.indexOf('local.nightly_database_url'));
    expect(resource).toMatch(/nba-analytics-data-260029269390/);
    expect(resource).toMatch(/trim\(var\.nba_raw_prefix, "\/"\) == "raw"/);
  });

  it('allows put and get only on the season-2026 games and stats prefixes', () => {
    expect(policy.match(/"s3:[A-Za-z*]+"/g)).toEqual(['"s3:PutObject"', '"s3:GetObject"']);
    expect(policy).not.toMatch(/s3:\*|s3:Delete|s3:List|s3:PutObjectAcl|s3:PutBucket/);
    expect(policy).toMatch(/role\s*=\s*aws_iam_role\.lambda_nightly_bdl_execution\.id/);
    expect(policy.match(/arn:aws:s3:::[^"]*/g)).toEqual([GAMES_ARN, STATS_ARN]);
    expect(policy).not.toMatch(/player_prop|historical-props|acq_scoreboard|acq_box/);
  });

  it('keeps bucket denies compatible with conditional create and does not deny readback', () => {
    expect(durability).toMatch(/entity=acq_games\/\*"/);
    expect(durability).not.toMatch(/entity=acq_stats/);
    expect(durability).toMatch(/DenyImmutableUnlessCreateStar/);
    expect(durability).toMatch(/StringNotEquals = \{ "s3:if-none-match" = "\*" \}/);
    expect(durability).not.toMatch(/"s3:GetObject"/);
    expect(durability).not.toMatch(/"s3:ListBucket"/);
  });

  it('places both recovery families under the granted prefixes when the raw prefix is unset', () => {
    for (const family of ['games', 'stats'] as const) {
      const key = recoveryKey(family);
      expect(key.startsWith(`raw/source=balldontlie/league=nba/season=2026/entity=acq_${family}/`)).toBe(true);
      const resourceArn = `arn:aws:s3:::nba-analytics-data-260029269390/${key}`;
      const pattern = new RegExp(
        `^arn:aws:s3:::nba-analytics-data-260029269390/raw/source=balldontlie/league=nba/season=2026/entity=acq_${family}/.*$`
      );
      expect(resourceArn).toMatch(pattern);
    }
  });
});
