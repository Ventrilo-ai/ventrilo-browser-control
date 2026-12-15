import assert from 'node:assert/strict';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

import { buildSync } from 'esbuild';

const compiled = buildSync({
  entryPoints: [
    fileURLToPath(
      new URL('../../extension/dom-capture/lifecycle.ts', import.meta.url),
    ),
  ],
  bundle: true,
  write: false,
  format: 'iife',
  globalName: 'lifecycle',
}).outputFiles[0];
assert.ok(compiled);
const compiledSource = compiled.text;

const current = 'a'.repeat(64);
const previous = 'b'.repeat(64);

for (const mode of ['current', 'unowned', 'dispose', 'failure'] as const) {
  void it(`handles ${mode} snapshot resources during retirement`, () => {
    let disposed = false;
    const snapshot = (): void => undefined;
    if (mode === 'dispose' || mode === 'failure')
      Object.assign(snapshot, {
        dispose: () => {
          disposed = true;
          if (mode === 'failure') throw new Error('Cannot clean up decoder');
        },
      });
    const page = {
      ventriloSnapshot: snapshot,
      ventriloSnapshotBuild: mode === 'current' ? current : previous,
      ventriloCaptureBuild: current,
    };
    const result: unknown = runInNewContext(
      `${compiledSource}\nlifecycle.retireIsolatedRuntime(build, Date.now() + 1000)`,
      { window: page, build: current, Error },
    );
    assert.ok(typeof result === 'object' && result !== null);
    assert.equal(
      Reflect.get(result, 'refreshRequired'),
      mode === 'failure' || mode === 'unowned',
    );
    assert.equal(disposed, mode === 'dispose' || mode === 'failure');
    assert.equal(
      Object.hasOwn(page, 'ventriloSnapshot'),
      mode === 'current' || mode === 'failure' || mode === 'unowned',
    );
  });
}
