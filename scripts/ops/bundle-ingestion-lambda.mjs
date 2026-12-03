/**
 * Deterministic esbuild packaging for deployed ingestion Lambdas.
 * Mirrors lambda/game-status-sync/build.mjs: source → .package/dist → stable hash.
 *
 * Usage (repo root):
 *   node scripts/ops/bundle-ingestion-lambda.mjs --all
 *   node scripts/ops/bundle-ingestion-lambda.mjs --lambda=nightly-bdl-updater
 *   npm run build:ingestion-lambdas
 *
 * Does not copy .env or Terraform files. Does not invoke AWS.
 * --out-root=<dir> writes <dir>/<name>/.package instead; tests use it so they never
 * overwrite the lambda/<name>/.package artifacts that Terraform hashes.
 */

import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');

/** @typedef {{ dir: string, entries: Record<string, string> }} LambdaBundleSpec */

/** @type {Record<string, LambdaBundleSpec>} */
export const INGESTION_LAMBDA_BUNDLES = {
  'nightly-bdl-updater': {
    dir: 'lambda/nightly-bdl-updater',
    entries: { 'dist/index.js': 'index.ts' },
  },
  'odds-pre-game-snapshot': {
    dir: 'lambda/odds-pre-game-snapshot',
    entries: { 'dist/index.js': 'index.ts' },
  },
  'injuries-snapshot': {
    dir: 'lambda/injuries-snapshot',
    entries: { 'dist/index.js': 'index.ts' },
  },
  'player-props-snapshot': {
    dir: 'lambda/player-props-snapshot',
    entries: {
      'dist/controller.js': 'controller.ts',
      'dist/worker.js': 'worker.ts',
    },
  },
  'historical-finalizer': {
    dir: 'lambda/player-props-snapshot',
    entries: {
      'finalizer/historical-finalizer.js': 'src/historical-finalizer.ts',
    },
  },
  'shadow-projection': {
    dir: 'lambda/shadow-projection',
    entries: { 'dist/index.js': 'index.ts' },
  },
  'context-prospective-shadow': {
    dir: 'lambda/context-prospective-shadow',
    entries: { 'dist/index.js': 'index.ts' },
    // Frozen model artifacts are read at runtime with readFileSync(join(process.cwd(), ...)).
    // Lambda's cwd is the package root (/var/task), so they ship at the same relative paths.
    assets: [
      'lib/context-projection/artifacts/model_artifact.json',
      'lib/context-projection/artifacts/aux-min-model_artifact.json',
    ],
  },
  'projection-ledger': {
    dir: 'lambda/projection-ledger',
    entries: { 'dist/index.js': 'index.ts' },
  },
};

async function resolveEsbuild() {
  const require = createRequire(path.join(root, 'package.json'));
  const searchPaths = [
    root,
    path.join(root, 'node_modules/tsx'),
    path.join(root, 'node_modules/vitest'),
  ];
  for (const p of searchPaths) {
    try {
      const resolved = require.resolve('esbuild', { paths: [p] });
      return await import(pathToFileURL(resolved).href);
    } catch {
      /* next */
    }
  }
  throw new Error(
    'esbuild not found. Install it (already a tsx/vitest transitive dep) or run npm install.'
  );
}

export function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

export async function bundleIngestionLambda(name, esbuild = null, outRoot = null) {
  const spec = INGESTION_LAMBDA_BUNDLES[name];
  if (!spec) {
    throw new Error(`Unknown ingestion Lambda bundle: ${name}`);
  }
  const engine = esbuild ?? (await resolveEsbuild());
  const lambdaRoot = path.join(root, spec.dir);
  const packageRoot = outRoot ? path.join(path.resolve(outRoot), name, '.package') : path.join(lambdaRoot, '.package');
  const hashes = {};

  for (const [outRel, entryRel] of Object.entries(spec.entries)) {
    const outfile = path.join(packageRoot, outRel);
    mkdirSync(path.dirname(outfile), { recursive: true });
    await engine.build({
      absWorkingDir: root,
      entryPoints: [path.join(lambdaRoot, entryRel)],
      bundle: true,
      platform: 'node',
      target: 'node22',
      format: 'cjs',
      outfile,
      alias: { '@': root },
      external: ['pg-native'],
      sourcemap: false,
      legalComments: 'none',
      logLevel: 'warning',
    });
    hashes[outRel] = sha256File(outfile);
  }
  for (const assetRel of spec.assets ?? []) {
    const dest = path.join(packageRoot, assetRel);
    mkdirSync(path.dirname(dest), { recursive: true });
    copyFileSync(path.join(root, assetRel), dest);
    hashes[assetRel] = sha256File(dest);
  }
  return hashes;
}

function parseArgs(argv) {
  const names = [];
  let all = false;
  let outRoot = null;
  for (const arg of argv) {
    if (arg === '--all') all = true;
    else if (arg.startsWith('--lambda=')) names.push(arg.slice('--lambda='.length));
    else if (arg.startsWith('--out-root=')) outRoot = arg.slice('--out-root='.length);
  }
  if (all) return { names: Object.keys(INGESTION_LAMBDA_BUNDLES), outRoot };
  if (names.length === 0) {
    throw new Error('Pass --all or --lambda=<name>');
  }
  return { names, outRoot };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { names, outRoot } = parseArgs(process.argv.slice(2));
  const esbuild = await resolveEsbuild();
  for (const name of names) {
    const hashes = await bundleIngestionLambda(name, esbuild, outRoot);
    for (const [file, hash] of Object.entries(hashes)) {
      console.log(`${name}/${file} sha256=${hash}`);
    }
  }
}
