import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const src = fs
  .readFileSync(path.resolve(__dirname, '../log-retention.tf'), 'utf8')
  .replace(/\r\n/g, '\n');

describe('CloudWatch log retention (R6C.1)', () => {
  it('manages retention for high-frequency, routine, and audit log groups', () => {
    expect(src).toContain('resource "aws_cloudwatch_log_group" "managed_retention"');
    expect(src).toContain('/aws/lambda/game-status-sync');
    expect(src).toContain('/aws/lambda/nba-player-props-ingestion-lambda');
    expect(src).toContain('/aws/lambda/nba-acquisition-retention');
    expect(src).toContain('/aws/lambda/court-context-historical-finalizer');
  });

  it('uses 14 / 30 / 90 day defaults and does not touch scoreboard ownership', () => {
    expect(src).toMatch(/days\s*=\s*14/);
    expect(src).toMatch(/days\s*=\s*30/);
    expect(src).toMatch(/days\s*=\s*90/);
    expect(src).not.toContain('/aws/lambda/scoreboard-collector');
  });

  it('does not create schedules or Lambda packages', () => {
    expect(src).not.toMatch(/aws_scheduler_schedule|aws_cloudwatch_event_rule|aws_lambda_function/);
  });
});
