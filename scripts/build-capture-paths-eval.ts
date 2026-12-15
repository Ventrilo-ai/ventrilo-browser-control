import { cp, rm } from 'node:fs/promises';

import { build } from 'esbuild';

import { extensionDefines, productionTarget } from './extension-defines.ts';

// The capture-paths eval extension is the built product extension with its
// service worker replaced by evals/capture-paths/worker/service-worker.ts. Run
// build:extension first.
const output = 'dist/evals/capture-paths-extension';

await rm(output, { recursive: true, force: true });
await cp('dist/extension', output, { recursive: true });
await build({
  entryPoints: {
    'service-worker': 'evals/capture-paths/worker/service-worker.ts',
  },
  outdir: output,
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'chrome155',
  define: await extensionDefines(productionTarget),
});
