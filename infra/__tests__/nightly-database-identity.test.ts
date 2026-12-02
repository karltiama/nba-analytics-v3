import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const src = fs.readFileSync(path.resolve(__dirname, '../lambda.tf'), 'utf8').replace(/\r\n/g, '\n');

describe('nightly database identity', () => {
  const resource = src.slice(src.indexOf('resource "aws_lambda_function" "nightly_bdl_updater"'));

  it('overrides the shared privileged URL with the nightly ingestion login', () => {
    expect(src).toMatch(/nightly_database_url\s*=\s*lookup\(var\.nightly_lambda_env, "SUPABASE_DB_URL", ""\)/);
    expect(resource).toMatch(/SUPABASE_DB_URL\s*=\s*local\.nightly_database_url/);
    const env = resource.slice(resource.indexOf('environment {'));
    expect(env.indexOf('var.lambda_env')).toBeLessThan(env.indexOf('local.nightly_database_url'));
    expect(resource).toMatch(/precondition[\s\S]*court_context_ingestion/);
    expect(resource).not.toMatch(/SUPABASE_DB_URL\s*=\s*lookup\(var\.lambda_env/);
  });
});
