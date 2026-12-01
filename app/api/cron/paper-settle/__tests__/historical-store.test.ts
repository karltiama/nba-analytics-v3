import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const { runPaperSettlement, runFeedSettlement, configuredRestorationStore } = vi.hoisted(() => ({
  runPaperSettlement: vi.fn(),
  runFeedSettlement: vi.fn(),
  configuredRestorationStore: vi.fn(),
}));

vi.mock('@/lib/betting/paper-settle-runner', () => ({
  runPaperSettlement: (...args: unknown[]) => runPaperSettlement(...args),
}));

vi.mock('@/lib/feed/feed-store', () => ({
  runFeedSettlement: (...args: unknown[]) => runFeedSettlement(...args),
}));

vi.mock('@/lib/historical/props-restoration-product', () => ({
  configuredRestorationStore: () => configuredRestorationStore(),
  loadRestorationGame: vi.fn(),
  preservedClosingVerdict: vi.fn(),
  researchClosingVerdict: vi.fn(),
}));

vi.mock('@/lib/historical/props-historical-selection', () => ({
  selectHistoricalPopulation: vi.fn(),
}));

vi.mock('@/lib/historical/props-research-archive', () => ({
  readResearchArtifact: vi.fn(),
}));

import { GET } from '@/app/api/cron/paper-settle/route';

const restoration = { marker: 'restoration-store' };

describe('GET /api/cron/paper-settle historical store', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.DATA_MODE = 'live_api';
    process.env.OFFSEASON_MODE = '0';
    process.env.CRON_DRY_RUN = '0';
    delete process.env.CRON_SECRET;
    delete process.env.PAPER_SETTLE_CRON_SECRET;
    configuredRestorationStore.mockReturnValue(restoration);
    runPaperSettlement.mockResolvedValue({ examined: 0, settled: 0, skippedNoBoxScore: 0 });
    runFeedSettlement.mockResolvedValue({ settled: 0 });
  });

  afterEach(() => {
    delete process.env.DATA_MODE;
    delete process.env.OFFSEASON_MODE;
    delete process.env.CRON_DRY_RUN;
    delete process.env.HISTORICAL_PROPS_SOURCE;
  });

  it('supplies the restoration store when s3_historical is selected', async () => {
    process.env.HISTORICAL_PROPS_SOURCE = 's3_historical';
    const response = await GET(new NextRequest('http://localhost/api/cron/paper-settle'));
    expect(response.status).toBe(200);
    const options = runPaperSettlement.mock.calls[0]?.[0] as { confirmPreservedLine?: unknown } | undefined;
    expect(typeof options?.confirmPreservedLine).toBe('function');
    expect(configuredRestorationStore).toHaveBeenCalled();
  });

  it('leaves relational settlement unchanged when the historical source is postgres', async () => {
    delete process.env.HISTORICAL_PROPS_SOURCE;
    const response = await GET(new NextRequest('http://localhost/api/cron/paper-settle'));
    expect(response.status).toBe(200);
    const options = runPaperSettlement.mock.calls[0]?.[0] as { confirmPreservedLine?: unknown } | undefined;
    expect(options?.confirmPreservedLine).toBeUndefined();
  });
});
