import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  browserRequestSchema,
  threadContextSchema,
} from '../../src/browser-bridge/index.ts';
import { splitCaptions } from '../../src/browser-bridge/server.ts';

void it('keeps captions for the Monitor and out of what the extension receives', () => {
  const request = browserRequestSchema.parse({
    type: 'tabs',
    id: '01a1c77a-1ea1-7411-ad9c-fe4a493153cb',
    browser: '58468bb5-12f4-4215-bd95-1dd34a984709',
    context: {
      thread: '1234567890abcdef1234567890abcdef',
      label: 'Homes',
      caption_title: 'Listed tabs',
      caption: 'Checking which tabs are open.',
    },
  });
  assert.equal(request.type, 'tabs');
  const { captions, context } = splitCaptions(request.context);
  assert.deepEqual(captions, {
    caption_title: 'Listed tabs',
    caption: 'Checking which tabs are open.',
  });
  // An extension built before captions parses its context strictly.
  const before = threadContextSchema.omit({
    caption_title: true,
    caption: true,
  });
  assert.deepEqual(before.parse({ ...context, checkpoint: 1 }), {
    thread: '1234567890abcdef1234567890abcdef',
    label: 'Homes',
    checkpoint: 1,
  });
});
