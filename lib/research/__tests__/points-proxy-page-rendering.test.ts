import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const getText = vi.fn();

vi.mock('@aws-sdk/client-s3', () => ({
  S3Client: class S3Client {},
}));

vi.mock('@/lib/aws/s3', () => ({
  S3Storage: class S3Storage {
    bucket: string;
    constructor(args: { bucket: string }) {
      this.bucket = args.bucket;
    }
    getText = getText;
  },
}));

import { loadPointsProxyResearchLab } from '@/lib/research/points-proxy-research-service';

const pageSource = readFileSync(
  join(__dirname, '../../../app/research/points-proxy-strategies/page.tsx'),
  'utf8'
);

describe('points proxy research page rendering', () => {
  beforeEach(() => {
    getText.mockReset();
    delete process.env.NBA_DATA_BUCKET;
  });

  it('renders at request time so production builds do not read S3', () => {
    expect(pageSource).toMatch(/export const dynamic = 'force-dynamic'/);
    expect(pageSource).toMatch(/loadPointsProxyResearchLab\(\)/);
    expect(pageSource).not.toMatch(/try\s*\{[\s\S]*loadPointsProxyResearchLab/);
  });

  it('does not turn a runtime archive credential failure into an empty success', async () => {
    process.env.NBA_DATA_BUCKET = 'placeholder-bucket';
    const failure = new Error('Could not load credentials from any providers');
    failure.name = 'CredentialsProviderError';
    getText.mockRejectedValue(failure);

    await expect(loadPointsProxyResearchLab()).rejects.toMatchObject({
      name: 'CredentialsProviderError',
    });
  });
});
