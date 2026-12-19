import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { INJURY_RETENTION_DAYS, INJURY_RETENTION_MAX_DAY_ROWS } from '@/lib/injuries/daily-retention';

const read = (name: string) =>
  fs.readFileSync(path.resolve(__dirname, '../..', name), 'utf8').replace(/\r\n/g, '\n');
const tf = read('infra/injury-retention.tf');
const sql = read('db/schemas/MIGRATION_injury_retention.sql');

describe('injury retention infrastructure', () => {
  it('creates nothing and deletes nothing by default', () => {
    expect(tf).toMatch(/variable "injury_retention_create"[\s\S]*?default\s*=\s*false/);
    expect(tf).toMatch(/variable "injury_retention_mode"[\s\S]*?default\s*=\s*"plan"/);
    const resources = tf.split('\nresource "').slice(1);
    expect(resources.length).toBeGreaterThan(0);
    for (const body of resources) expect(body, body.slice(0, 60)).toMatch(/count\s*=\s*var\.injury_retention_create \? 1 : 0/);
  });

  it('cannot overwrite a day or delete a backup', () => {
    expect(tf).toMatch(/Sid\s*=\s*"CreateOnlyInjuryDays"[\s\S]*?"s3:if-none-match" = "\*"/);
    expect(tf).toMatch(/Sid\s*=\s*"DenyInjuryBackupDeletion"\s*\n\s*Effect\s*=\s*"Deny"/);
  });

  it('keeps the SQL limits equal to the job limits', () => {
    expect(sql).toContain(`::date - ${INJURY_RETENTION_DAYS} THEN`);
    expect(sql).toContain(`p_expected_rows > ${INJURY_RETENTION_MAX_DAY_ROWS}`);
  });

  it('gives the login no direct delete', () => {
    expect(sql).not.toMatch(/GRANT[^;]*DELETE[^;]*TO court_context_injury_retention;/);
    expect(sql).toMatch(/REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE raw\.player_injuries FROM court_context_injury_retention;/);
  });
});
