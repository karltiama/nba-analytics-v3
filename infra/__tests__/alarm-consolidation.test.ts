import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CLUSTER_WARNING_BYTES } from '@/lib/ops/storage-budget';
import { summarizeClassifications } from '../../lambda/odds-pre-game-snapshot/normal-path';

const dir = path.resolve(__dirname, '..');
const tf = fs.readdirSync(dir).filter((name) => name.endsWith('.tf'))
  .map((name) => fs.readFileSync(path.join(dir, name), 'utf8').replace(/\r\n/g, '\n')).join('\n');

function block(type: string, name: string): string {
  const start = tf.indexOf(`resource "${type}" "${name}"`);
  expect(start, name).toBeGreaterThanOrEqual(0);
  return tf.slice(start, tf.indexOf('\n}\n', start));
}

describe('alarm consolidation', () => {
  it('odds failures that lost their own alarm still make the run unsuccessful', () => {
    for (const cause of ['BUDGET_EXHAUSTED', 'BUDGET_UNAVAILABLE', 'RATE_LIMITED', 'INCOMPLETE'] as const) {
      for (const others of [[], ['COMPLETE'], ['PROVIDER_EMPTY'], ['SKIPPED'], ['STALE', 'COMPLETE']] as const) {
        const result = summarizeClassifications([cause, ...others]);
        expect(result.success, `${cause} ${others}`).toBe(false);
        expect(['SKIPPED', 'STALE']).not.toContain(result.status);
      }
    }
  });

  it('one retention alarm covers every failure outcome and still emails', () => {
    const filter = block('aws_cloudwatch_log_metric_filter', 'props_control_retention_failed');
    for (const outcome of [
      'archive_verification_failed', 'cold_archive_failed', 'database_failure', 'manifest_mismatch',
      'stale_manifest', 'external_manifest_rejected', 'deadline_exhausted',
    ]) expect(filter).toContain(`$.outcome = \\"${outcome}\\"`);
    expect(block('aws_cloudwatch_metric_alarm', 'props_control_retention_failed'))
      .toMatch(/alarm_actions\s*=\s*local\.ingestion_alarm_actions/);
  });

  it('warns about storage below the size that stops props pulls', () => {
    const filter = block('aws_cloudwatch_log_metric_filter', 'storage_early_warning');
    const bytes = Number(/clusterBytes >= (\d+)/.exec(filter)?.[1]);
    expect(bytes).toBeLessThan(CLUSTER_WARNING_BYTES);
    expect(bytes).toBeGreaterThan(CLUSTER_WARNING_BYTES * 0.95);
    expect(block('aws_cloudwatch_metric_alarm', 'storage_early_warning'))
      .toMatch(/alarm_actions\s*=\s*local\.ingestion_alarm_actions/);
  });

  it('the notification lists name only alarms that exist', () => {
    const names = [...tf.matchAll(/(?:critical|warning)_alarm_names = \[([\s\S]*?)\]/g)]
      .flatMap((match) => [...match[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]));
    const defined = [...tf.matchAll(/alarm_name\s*=\s*"([^"]+)"/g)].map((m) => m[1]);
    const patterns = defined.map((name) => new RegExp(`^${name.replace(/\$\{[^}]+\}/g, '.+')}$`));
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) expect(patterns.some((p) => p.test(name)), name).toBe(true);
  });
});
