import { copyFile, cp, rm } from 'node:fs/promises';

import { build } from 'esbuild';

import { extensionDefines, productionTarget } from './extension-defines.ts';

// The eval extension is the built product extension with its service worker
// replaced by evals/fidelity/worker/service-worker.ts. Run build:extension first.
const output = 'dist/evals/fidelity-extension';

await rm(output, { recursive: true, force: true });
await cp('dist/extension', output, { recursive: true });
await build({
  entryPoints: {
    'service-worker': 'evals/fidelity/worker/service-worker.ts',
    hit: 'evals/fidelity/worker/hit.ts',
  },
  outdir: output,
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'chrome155',
  define: await extensionDefines(productionTarget),
});
await copyFile('evals/fidelity/worker/hit.html', `${output}/hit.html`);
