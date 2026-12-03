import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (name: string) =>
  fs.readFileSync(path.resolve(__dirname, '..', name), 'utf8').replace(/\r\n/g, '\n');

describe('unrestricted apply hazards (R6C.2B)', () => {
  it('keeps props-control package_ready and scheduled_authorized fail-closed by default', () => {
    const src = read('props-control-retention.tf');
    expect(src).toMatch(/variable "props_control_retention_package_ready"[\s\S]*?default\s*=\s*false/);
    expect(src).toMatch(/variable "props_control_retention_scheduled_authorized"[\s\S]*?default\s*=\s*false/);
    expect(src).toContain('R6C.2B apply hazard');
    expect(src).toContain('count → 0');
  });

  it('documents shared player-props zip overwrite risk', () => {
    const src = read('lambda.tf');
    expect(src).toContain('Controller and worker share one zip');
    expect(src).toContain('R6C.2B');
    expect(src).toMatch(/source_code_hash\s*=\s*local\.player_props_bundle_hash/);
  });

  it('pins production Terraform guidance to 1.14.6 in the infra README', () => {
    const readme = read('README.md');
    expect(readme).toContain('Terraform 1.14.6');
    expect(readme).toContain('Unrestricted `terraform apply` is **NO-GO**');
    expect(readme).toContain('Do not use Homebrew 1.17.x for Court Context production');
  });
});
