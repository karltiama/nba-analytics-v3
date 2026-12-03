import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (name: string) =>
  fs.readFileSync(path.resolve(__dirname, '..', name), 'utf8').replace(/\r\n/g, '\n');

function block(src: string, type: string, name: string): string {
  const start = src.indexOf(`resource "${type}" "${name}"`);
  expect(start, name).toBeGreaterThanOrEqual(0);
  const next = src.indexOf('\nresource "', start + 10);
  return src.slice(start, next === -1 ? undefined : next);
}

describe('observability severity consolidation (R6C.1)', () => {
  it('documents P0–P3 on the shared SNS topic and keeps one topic', () => {
    const alerts = read('alerts.tf');
    expect(alerts).toContain('P0 Critical');
    expect(alerts).toContain('P3 Informational');
    expect(alerts).toMatch(/resource "aws_sns_topic" "ingestion_alerts"/);
    expect(alerts.match(/resource "aws_sns_topic"/g)?.length).toBe(1);
  });

  it('keeps missed-invocation silence as breaching only on schedule-gated alarms', () => {
    const alerts = read('alerts.tf');
    const storage = read('storage-capacity-alarms.tf');
    for (const name of [
      'game_status_sync_missed_cycles',
      'player_props_controller_missed_cycles',
      'injuries_missed_cycles',
    ]) {
      const body = block(alerts, 'aws_cloudwatch_metric_alarm', name);
      expect(body).toMatch(/treat_missing_data\s*=\s*"breaching"/);
      expect(body).toMatch(/count\s*=/);
    }
    const scoreboard = block(storage, 'aws_cloudwatch_metric_alarm', 'scoreboard_missed_invocations');
    expect(scoreboard).toMatch(/treat_missing_data\s*=\s*"breaching"/);
  });

  it('demotes props-control lock refusal to non-email P3', () => {
    const body = block(
      read('props-control-retention.tf'),
      'aws_cloudwatch_metric_alarm',
      'props_control_retention_lock_refusal'
    );
    expect(body).toContain('P3 informational');
    expect(body).not.toMatch(/alarm_actions/);
  });

  it('routes storage critical and scoreboard missed into User Notifications critical', () => {
    const rollout = read('user-notifications-rollout.tf');
    expect(rollout).toContain('"court-context-storage-capacity-critical"');
    expect(rollout).toContain('"court-context-scoreboard-missed-invocations"');
    expect(rollout).not.toContain('"nba-props-control-retention-lock-refusal"');
    expect(rollout).toMatch(/length\(local\.critical_alarm_names\) == 12/);
    expect(rollout).toMatch(/length\(local\.warning_alarm_names\) == 33/);
  });
});
