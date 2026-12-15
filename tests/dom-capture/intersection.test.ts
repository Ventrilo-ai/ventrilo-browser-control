import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { runInThisContext } from 'node:vm';

import ts from 'typescript';

import {
  runPageScheduler,
  type Clip,
  type Edges,
  type IntersectionRules,
} from '../../extension/dom-capture/scheduler.ts';

function isRules(value: unknown): value is IntersectionRules {
  if (typeof value !== 'object' || value === null) return false;
  return [
    'parseMargin',
    'expand',
    'intersect',
    'thresholdIndex',
    'stateOf',
    'changed',
  ].every((name) => typeof Reflect.get(value, name) === 'function');
}

// Chrome serializes runPageScheduler into the page, so the rules it nests
// cannot come from a module. The tests run that nested function's own text.
function serializedRules(): IntersectionRules {
  const source = runPageScheduler.toString();
  const file = ts.createSourceFile(
    'scheduler.js',
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  );
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isFunctionDeclaration(node) &&
      node.name?.text === 'intersectionRules'
    )
      found.push(node.getText(file));
    ts.forEachChild(node, visit);
  };
  visit(file);
  const [text] = found;
  if (found.length !== 1 || text === undefined)
    throw new Error('runPageScheduler must nest one intersectionRules.');
  const rules: unknown = runInThisContext(`(${text})()`);
  if (!isRules(rules))
    throw new Error('intersectionRules returned an unexpected shape.');
  return rules;
}

const rules = serializedRules();
const viewport: Edges = { left: 0, top: 0, right: 1280, bottom: 800 };
const box = (left: number, top: number, width: number, height: number) => ({
  left,
  top,
  right: left + width,
  bottom: top + height,
});
const px = (value: number) => ({ value, percent: false });
const percent = (value: number) => ({ value, percent: true });

void describe('intersection root and scroll margins', () => {
  void it('expands one to four lengths like the margin shorthand', () => {
    assert.deepEqual(rules.parseMargin('10px'), [
      px(10),
      px(10),
      px(10),
      px(10),
    ]);
    assert.deepEqual(rules.parseMargin('10px 20%'), [
      px(10),
      percent(20),
      px(10),
      percent(20),
    ]);
    assert.deepEqual(rules.parseMargin(' 1px  2px 3px '), [
      px(1),
      px(2),
      px(3),
      px(2),
    ]);
    assert.deepEqual(rules.parseMargin('-3px 10px -3px .5px'), [
      px(-3),
      px(10),
      px(-3),
      px(0.5),
    ]);
  });

  void it('rejects anything but one to four px or % lengths', () => {
    for (const text of ['', '10', '1em', '1px 2px 3px 4px 5px', 'calc(1px)'])
      assert.equal(rules.parseMargin(text), null, text);
  });

  void it('resolves percentages against the box they expand', () => {
    const margin = rules.parseMargin('10% 5px 0px 50%');
    assert.ok(margin);
    assert.deepEqual(rules.expand(box(0, 0, 1000, 800), [margin]), {
      left: -500,
      top: -80,
      right: 1005,
      bottom: 800,
    });
  });

  void it('adds a scroll margin to a root margin on the same box', () => {
    const root = rules.parseMargin('10%');
    const scroll = rules.parseMargin('20px 10%');
    assert.ok(root);
    assert.ok(scroll);
    assert.deepEqual(rules.expand(box(0, 0, 100, 200), [root, scroll]), {
      left: -20,
      top: -40,
      right: 120,
      bottom: 240,
    });
  });
});

void describe('intersection geometry', () => {
  const thresholds = [0];

  void it('reports a target inside the root as wholly visible', () => {
    const target = box(10, 10, 100, 50);
    assert.deepEqual(rules.intersect(target, [], viewport, thresholds), {
      intersecting: true,
      rect: target,
      ratio: 1,
      index: 1,
      visible: false,
    });
  });

  void it('measures the share of a target the root shows', () => {
    const result = rules.intersect(
      box(0, 700, 100, 200),
      [],
      viewport,
      [0, 0.5, 1],
    );
    assert.equal(result.intersecting, true);
    assert.equal(result.ratio, 0.5);
    assert.deepEqual(result.rect, box(0, 700, 100, 100));
    assert.equal(result.index, 2);
  });

  void it('reports a target beyond the root as not intersecting', () => {
    assert.deepEqual(
      rules.intersect(box(0, 2000, 100, 100), [], viewport, thresholds),
      {
        intersecting: false,
        rect: { left: 0, top: 0, right: 0, bottom: 0 },
        ratio: 0,
        index: 0,
        visible: false,
      },
    );
  });

  void it('reports a share below the first threshold as not intersecting', () => {
    // Chrome keeps the measured share but reports no intersection.
    const result = rules.intersect(box(0, 750, 100, 200), [], viewport, [0.5]);
    assert.equal(result.intersecting, false);
    assert.equal(result.index, 0);
    assert.equal(result.ratio, 0.25);
    assert.deepEqual(result.rect, box(0, 750, 100, 50));
  });

  void it('counts edge-adjacent targets as intersecting', () => {
    const touching = rules.intersect(
      box(0, 800, 100, 100),
      [],
      viewport,
      thresholds,
    );
    assert.equal(touching.intersecting, true);
    assert.equal(touching.ratio, 0);
    // A zero-area target that touches the root is wholly visible.
    const empty = rules.intersect(box(50, 800, 0, 0), [], viewport, [0, 1]);
    assert.equal(empty.intersecting, true);
    assert.equal(empty.ratio, 1);
    assert.equal(empty.index, 2);
    const away = rules.intersect(box(50, 801, 0, 0), [], viewport, [0, 1]);
    assert.equal(away.intersecting, false);
  });

  void it('lets a root margin admit a target below the viewport', () => {
    const target = box(0, 1000, 100, 100);
    assert.equal(
      rules.intersect(target, [], viewport, thresholds).intersecting,
      false,
    );
    const margin = rules.parseMargin('0px 0px 300px 0px');
    assert.ok(margin);
    const result = rules.intersect(
      target,
      [],
      rules.expand(viewport, [margin]),
      thresholds,
    );
    assert.equal(result.intersecting, true);
    assert.equal(result.ratio, 1);
  });

  void it('clips by ancestors only on the axes they clip', () => {
    const target = box(0, 300, 100, 100);
    const vertical: Clip = { edges: box(0, 0, 500, 200), x: false, y: true };
    const horizontal: Clip = {
      edges: box(0, 0, 50, 200),
      x: true,
      y: false,
    };
    assert.equal(
      rules.intersect(target, [vertical], viewport, thresholds).intersecting,
      false,
    );
    const clipped = rules.intersect(target, [horizontal], viewport, thresholds);
    assert.equal(clipped.intersecting, true);
    assert.equal(clipped.ratio, 0.5);
    assert.deepEqual(clipped.rect, box(0, 300, 50, 100));
  });

  void it('reports an unrelated or unrendered target as not intersecting', () => {
    const result = rules.intersect(box(0, 0, 10, 10), [], null, [0.5]);
    assert.equal(result.intersecting, false);
    assert.equal(result.index, 0);
  });
});

void describe('intersection notifications', () => {
  void it('indexes the first threshold above the ratio', () => {
    assert.equal(rules.thresholdIndex([0], 0), 1);
    assert.equal(rules.thresholdIndex([0.5], 0), 0);
    assert.equal(rules.thresholdIndex([0, 0.5, 1], 0.25), 1);
    assert.equal(rules.thresholdIndex([0, 0.5, 1], 0.5), 2);
    assert.equal(rules.thresholdIndex([0, 0.5, 1], 1), 3);
  });

  void it('reads a browser entry as its notification state', () => {
    assert.deepEqual(rules.stateOf([0, 0.5], true, 0.75, false), {
      index: 2,
      intersecting: true,
      visible: false,
    });
    // A target that does not intersect has index 0, whatever its ratio.
    assert.deepEqual(rules.stateOf([0.5], false, 0.25, true), {
      index: 0,
      intersecting: false,
      visible: true,
    });
  });

  void it('notifies first, then on a threshold, intersection or visibility change', () => {
    const state = { index: 0, intersecting: false, visible: false };
    assert.equal(rules.changed(null, state), true);
    assert.equal(rules.changed(state, { ...state }), false);
    assert.equal(rules.changed(state, { ...state, index: 1 }), true);
    // Same index, as with threshold [0.5] for ratios 0 and 0.2.
    assert.equal(rules.changed(state, { ...state, intersecting: true }), true);
    assert.equal(rules.changed(state, { ...state, visible: true }), true);
  });
});
