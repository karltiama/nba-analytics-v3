import { describe, expect, it } from 'vitest';
import { S3Client } from '@aws-sdk/client-s3';
import {
  PRODUCTION_RESTORATION_BUCKET,
  PRODUCTION_RESTORATION_ROLE_ARN,
  assertProductionRestorationTarget,
  isProductionHistoricalObjectKey,
  productionReadStore,
  productionRestorationEnabled,
} from '@/lib/historical/props-production-reader';
import { PropsArchiveError } from '@/lib/historical/props-observation-archive';

const enabled = {
  HISTORICAL_PROPS_SOURCE: 'restoration',
  HISTORICAL_RESTORATION_TARGET: 'production',
  HISTORICAL_PRODUCTION_READER: 'enabled',
  HISTORICAL_RESTORATION_BUCKET: PRODUCTION_RESTORATION_BUCKET,
  VERCEL: '1',
  VERCEL_ENV: 'production',
};

describe('production restoration reader', () => {
  it('stays disabled unless every production flag is set', () => {
    expect(productionRestorationEnabled({} as unknown as NodeJS.ProcessEnv)).toBe(false);
    expect(productionRestorationEnabled({ HISTORICAL_PROPS_SOURCE: 'restoration' } as unknown as NodeJS.ProcessEnv)).toBe(false);
    expect(productionRestorationEnabled(enabled as unknown as NodeJS.ProcessEnv)).toBe(true);
  });

  it('refuses another bucket, a custom endpoint, and the publication role', () => {
    expect(() => assertProductionRestorationTarget({ ...enabled, HISTORICAL_RESTORATION_BUCKET: 'other' } as unknown as NodeJS.ProcessEnv)).toThrow(/different bucket/);
    expect(() => assertProductionRestorationTarget({ ...enabled, HISTORICAL_RESTORATION_ENDPOINT: 'http://127.0.0.1:9000' } as unknown as NodeJS.ProcessEnv)).toThrow(/custom endpoint/);
    expect(() => assertProductionRestorationTarget({
      ...enabled,
      HISTORICAL_RESTORATION_ROLE_ARN: 'arn:aws:iam::260029269390:role/court-context-props-offline-publication',
    } as unknown as NodeJS.ProcessEnv)).toThrow(/publication role/);
    expect(() => assertProductionRestorationTarget({ ...enabled, VERCEL: '0' } as unknown as NodeJS.ProcessEnv)).toThrow(/disabled/);
    expect(PRODUCTION_RESTORATION_ROLE_ARN).toBe('arn:aws:iam::260029269390:role/court-context-restoration-read-production');
  });

  it('treats a denied read as unavailable and a missing object as absent', async () => {
    const key = 'historical-props/schema=props-source-restoration.v1/game=18447934/provenance.json';
    const denied = { send: async () => { throw Object.assign(new Error('AccessDenied'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } }); } };
    await expect(productionReadStore(denied as unknown as S3Client).get(key, 1024)).rejects.toThrow(/does not prove the object is absent/);
    const missing = { send: async () => { throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } }); } };
    await expect(productionReadStore(missing as unknown as S3Client).get(key, 1024)).resolves.toBeNull();
    const outside = { send: async () => ({ Body: { transformToByteArray: async () => new Uint8Array() } }) };
    await expect(productionReadStore(outside as unknown as S3Client).get('current/pointer.json', 1024)).rejects.toThrow(/outside the namespace/);
  });

  it('lists one exact pointer before treating a 403 get as missing', async () => {
    const key = 'historical-props/schema=props-source-restoration.v1/game=18447934/published.json';
    const seen: string[] = [];
    const missing = {
      async send(command: { constructor: { name: string }; input?: { Prefix?: string; MaxKeys?: number } }) {
        seen.push(command.constructor.name);
        expect(command.input?.Prefix).toBe(key);
        expect(command.input?.MaxKeys).toBe(1);
        return { Contents: [{ Key: `${key}.bak` }] };
      },
    };
    await expect(productionReadStore(missing as unknown as S3Client).locate!(key)).resolves.toBe('missing');
    expect(seen).toEqual(['ListObjectsV2Command']);
    const denied = {
      async send() {
        throw Object.assign(new Error('AccessDenied'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } });
      },
    };
    await expect(productionReadStore(denied as unknown as S3Client).locate!(key)).resolves.toBe('denied');
  });

  it('allows exact research.v2 and research.v1 pointer discovery without weakening the single-pointer guard', async () => {
    const v2 = 'historical-props/schema=props-research.v2/game=21718234/published.json';
    const v1 = 'historical-props/schema=props-research.v1/game=21718234/published.json';
    const restoration = 'historical-props/schema=props-source-restoration.v1/game=21717922/published.json';
    expect(isProductionHistoricalObjectKey(v2)).toBe(true);
    expect(isProductionHistoricalObjectKey(v1)).toBe(true);
    expect(isProductionHistoricalObjectKey(restoration)).toBe(true);
    expect(isProductionHistoricalObjectKey('historical-props/schema=props-research.v2/game=21718234/')).toBe(false);
    expect(isProductionHistoricalObjectKey('current/boards/21718234/published.json')).toBe(false);

    const listed: string[] = [];
    const client = {
      async send(command: { constructor: { name: string }; input?: { Prefix?: string; MaxKeys?: number } }) {
        listed.push(command.input?.Prefix ?? '');
        expect(command.input?.MaxKeys).toBe(1);
        return { Contents: [{ Key: command.input?.Prefix }] };
      },
    };
    const store = productionReadStore(client as unknown as S3Client, isProductionHistoricalObjectKey);
    await expect(store.locate!(v2)).resolves.toBe('present');
    await expect(store.locate!(v1)).resolves.toBe('present');
    await expect(store.locate!(restoration)).resolves.toBe('present');
    expect(listed).toEqual([v2, v1, restoration]);
    await expect(store.locate!('historical-props/schema=props-research.v2/game=21718234/objects/')).rejects.toBeInstanceOf(
      PropsArchiveError,
    );
    await expect(store.locate!('historical-props/schema=props-research.v2/game=21718234/objects/')).rejects.toThrow(
      /production historical discovery is only for one published pointer/,
    );
  });
});
