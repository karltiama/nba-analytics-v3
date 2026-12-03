import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const outfile = path.join(here, '.package/dist/index.js');

async function resolveEsbuild() {
  const require = createRequire(path.join(root, 'package.json'));
  const resolved = require.resolve('esbuild', { paths: [root, path.join(root, 'node_modules/tsx')] });
  return import(pathToFileURL(resolved).href);
}

const esbuild = await resolveEsbuild();
mkdirSync(path.dirname(outfile), { recursive: true });
await esbuild.build({
  absWorkingDir: root,
  entryPoints: [path.join(here, 'index.ts')],
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  outfile,
  alias: { '@': root },
  external: ['pg-native'],
  sourcemap: false,
  legalComments: 'none',
  logLevel: 'info',
});
console.log(`props-control-retention bundle written: ${path.relative(root, outfile)}`);
