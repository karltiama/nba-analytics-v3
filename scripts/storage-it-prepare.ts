/**
 * Apply the isolated acquisition schema and create the local test bucket.
 * Usage: npx tsx scripts/storage-it-prepare.ts <env-file>
 */
import path from 'node:path';
import { ensureStorageItBucket, ensureStorageItSchema, loadStorageItEnv } from '../lib/acquisition/storage-it';

async function main() {
  const file = process.argv[2];
  if (!file) {
    console.error('usage: tsx scripts/storage-it-prepare.ts <env-file>');
    process.exit(1);
  }
  const config = loadStorageItEnv(file);
  await ensureStorageItSchema(config, path.resolve(__dirname, '..'));
  await ensureStorageItBucket(config);
  console.log('isolated schema and bucket ready');
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : 'storage-it prepare failed';
  console.error(message);
  process.exit(1);
});
