import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  fieldRingKeyframes,
  pointerLoopMotion,
  pointerMotion,
} from '../extension/agent-pointer.ts';

const stops = (frames: readonly Keyframe[]): unknown[] =>
  frames.map((frame) => frame['transform']);

void it('visits every point in order and rests on the last', () => {
  const motion = pointerMotion(
    null,
    [
      { x: 10, y: 20 },
      { x: 30, y: 40 },
    ],
    1,
    10_000,
  );
  // Appears in place at the first point, then holds at each while it presses.
  assert.equal(motion.travel[0]?.['opacity'], 0);
  assert.deepEqual(stops(motion.travel).slice(1), [
    'translate(10px, 20px) scale(1)',
    'translate(10px, 20px) scale(1)',
    'translate(30px, 40px) scale(1)',
    'translate(30px, 40px) scale(1)',
  ]);
  assert.equal(motion.travel.at(-1)?.offset, 1);
  assert.equal(motion.press.at(-1)?.['transform'], 'scale(1)');
  assert.equal(
    stops(motion.press).filter((stop) => stop === 'scale(0.82)').length,
    2,
  );
  for (const frames of [motion.travel, motion.press]) {
    const offsets = frames.map((frame) => frame.offset ?? -1);
    assert.deepEqual(
      offsets,
      [...offsets].sort((a, b) => a - b),
    );
    assert.ok(offsets.every((offset) => offset >= 0 && offset <= 1));
  }
});

void it('glides in from the previous resting point', () => {
  const motion = pointerMotion({ x: 0, y: 0 }, [{ x: 300, y: 0 }], 1, 10_000);
  const start = motion.travel[0];
  assert.ok(start !== undefined);
  assert.equal(start['opacity'], 1);
  assert.equal(start['transform'], 'translate(0px, 0px) scale(1)');
});

void it('speeds a long batch up to fit its budget without dropping points', () => {
  const points = Array.from({ length: 8 }, (_, at) => ({ x: at * 150, y: 0 }));
  const [first, ...rest] = points;
  assert.ok(first !== undefined);
  const unhurried = pointerMotion({ x: 0, y: 300 }, [first, ...rest], 1, 1e6);
  const hurried = pointerMotion({ x: 0, y: 300 }, [first, ...rest], 1, 750);
  assert.ok(unhurried.totalMs > 750);
  assert.equal(hurried.totalMs, 750);
  assert.equal(
    stops(hurried.press).filter((stop) => stop === 'scale(0.82)').length,
    8,
  );
});

void it('loops smoothly while in flight and syncs field ring keyframes', () => {
  const single = pointerLoopMotion([{ x: 10, y: 20 }], 1, 3200);
  assert.equal(
    single.travel[0]?.['transform'],
    single.travel.at(-1)?.['transform'],
  );
  assert.equal(single.press[0]?.offset, 0);
  assert.equal(single.press.at(-1)?.offset, 1);

  const multi = pointerLoopMotion(
    [
      { x: 10, y: 20 },
      { x: 50, y: 60 },
      { x: 90, y: 100 },
    ],
    1,
    3200,
  );
  assert.equal(multi.visits.length, 3);
  // Seamless loop: starts and ends on the exact same transform & opacity.
  assert.equal(
    multi.travel[0]?.['transform'],
    multi.travel.at(-1)?.['transform'],
  );
  assert.equal(multi.travel[0]?.['opacity'], 1);
  assert.equal(multi.travel.at(-1)?.['opacity'], 1);
  for (const frames of [multi.travel, multi.press]) {
    const offsets = frames.map((frame) => frame.offset ?? -1);
    assert.deepEqual(
      offsets,
      [...offsets].sort((a, b) => a - b),
    );
    assert.equal(offsets[0], 0);
    assert.equal(offsets.at(-1), 1);
  }
  for (const loop of [false, true]) {
    for (const visit of multi.visits) {
      const ringFrames = fieldRingKeyframes(visit, multi.totalMs, loop);
      const offsets = ringFrames.map((frame) => frame.offset ?? -1);
      assert.deepEqual(
        offsets,
        [...offsets].sort((a, b) => a - b),
      );
      assert.equal(offsets[0], 0);
      assert.equal(offsets.at(-1), 1);
      if (loop) {
        assert.equal(
          ringFrames[0]?.['opacity'],
          ringFrames.at(-1)?.['opacity'],
        );
        assert.equal(
          ringFrames[0]?.['transform'],
          ringFrames.at(-1)?.['transform'],
        );
      }
    }
  }
});
