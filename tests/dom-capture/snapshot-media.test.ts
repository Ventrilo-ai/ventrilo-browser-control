import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { sizesWithoutAuto } from '../../extension/dom-capture/snapshot/media.ts';

void describe('sizesWithoutAuto', () => {
  void it('replaces a lone auto with the laid-out width', () => {
    assert.equal(sizesWithoutAuto('auto', 320), '320px');
    assert.equal(sizesWithoutAuto(' AUTO ', 320.5), '320.5px');
  });

  void it('keeps the fallback entries after a leading auto', () => {
    assert.equal(
      sizesWithoutAuto('auto, (max-width: 600px) 100vw, 50vw', 412.3333),
      '412.333px, (max-width: 600px) 100vw, 50vw',
    );
  });

  void it('leaves sizes without a leading auto unchanged', () => {
    for (const sizes of [
      '(max-width: 600px) 100vw, 50vw',
      '100vw, auto',
      'autoplay',
      '',
    ])
      assert.equal(sizesWithoutAuto(sizes, 320), sizes);
  });
});
