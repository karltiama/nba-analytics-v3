import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

function read(rel: string): string {
  return fs.readFileSync(path.resolve(__dirname, rel), 'utf8').replace(/\r\n/g, '\n');
}

function ruleBlock(src: string): string {
  const start = src.indexOf('resource "aws_s3_bucket_lifecycle_configuration" "current_board_pointer_versions"');
  expect(start).toBeGreaterThan(-1);
  return src.slice(start);
}

describe('current-board pointer lifecycle filter (R6C.2A)', () => {
  const src = read('../s3-current-board-lifecycle.tf');
  const prefix = src.match(/current_board_pointer_prefix\s*=\s*"([^"]+)"/)?.[1];

  it('uses a prefix rule for noncurrent pointer versions and aborts incomplete multiparts', () => {
    expect(prefix).toBe('current/source=balldontlie/league=nba/entity=player_prop_current/');
    const rule = ruleBlock(src);
    expect(rule).toMatch(/id\s*=\s*"current-board-pointer-noncurrent-versions"/);
    expect(rule).toMatch(/noncurrent_days\s*=\s*7/);
    expect(rule).toMatch(/id\s*=\s*"abort-incomplete-multipart-uploads"/);
    expect(rule).toMatch(/days_after_initiation\s*=\s*7/);
    expect(rule).not.toMatch(/transition\s*\{/);
    expect(rule).not.toMatch(/expired_object_delete_marker/);
    expect(rule).not.toMatch(/^\s*expiration\s*\{/m);
    expect(rule).toMatch(/bucket\s*=\s*var\.nba_data_bucket_name/);
    expect(rule).toMatch(/count\s*=\s*var\.nba_data_bucket_name\s*!=\s*""\s*\?\s*1\s*:\s*0/);
  });

  it('selects pointer keys and leaves every other bucket family out', () => {
    expect(prefix).toBeTruthy();
    const cases: Array<[string, boolean]> = [
      ['current/source=balldontlie/league=nba/entity=player_prop_current/game_id=21718181/pointer.json', true],
      [
        'raw/source=balldontlie/league=nba/season=2026/entity=player_prop_snapshots/game_date=2026-11-24/game_id=21718181/snapshot_at=20261124T190000000Z__pull=1.json.gz',
        false,
      ],
      [
        'raw/source=balldontlie/league=nba/season=2026/entity=player_prop_snapshots/game_date=2026-11-24/game_id=21718181/snapshot_at=20261124T190000000Z__pull=1.json.gz.publication.json',
        false,
      ],
      [
        'raw/source=balldontlie/league=nba/season=2026/entity=acq_games/obs_date=2026-11-30/scope=query/scope_id=x/obs=20261130T000000000Z__run=1__req=1__p=0000.json.gz',
        false,
      ],
      ['raw/source=existing_ingestion/league=nba/season=2025/entity=player_props_raw_v2/part.json.gz', false],
      ['raw/source=existing_ingestion/league=nba/season=2026/entity=raw_player_injuries/part.json.gz', false],
      ['raw/source=balldontlie/league=nba/season=2026/entity=player_injuries/obj.json.gz', false],
      ['historical-board/version=historical-board-archive.v1/backup_id=cc-pg-logical-20261114T191459Z/date=2026-11-13.json.gz', false],
      ['historical-props/schema=props-observations.v1/game=21718181/objects/o.json.gz', false],
      ['historical-props/schema=props-research.v1/game=21718181/objects/o.json.gz', false],
      ['historical-props/schema=props-research.v2/game=21718181/objects/o.json.gz', false],
      ['historical-props/schema=props-source-restoration.v1/game=21718181/published.json', false],
      ['historical-props/schema=props-publication-owner.v1/game=21718181/owner.json', false],
      ['ops-ledger/version=acq-ledger-cold.v1/entry.json', false],
      ['ops-ledger/version=props-control-cold.v1/entry.json', false],
      ['archive/source=court-context/export.json', false],
      ['backups/court-context/odds.json.gz', false],
      ['research/models/model.json', false],
      ['current/source=balldontlie/league=nba/entity=something_else/object.json', false],
    ];
    for (const [key, selected] of cases) {
      expect(key.startsWith(prefix!), key).toBe(selected);
    }
  });

  it('does not manage the Terraform state bucket from this resource', () => {
    expect(src).not.toContain('court-context-tfstate');
    expect(src).not.toContain('aws_s3_bucket.state');
  });
});
