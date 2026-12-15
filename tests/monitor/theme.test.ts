import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  applyTheme,
  parseTheme,
  readTheme,
  saveTheme,
  watchTheme,
} from '../../extension/agents/theme.ts';

void test('a saved appearance is light, dark or otherwise system', () => {
  assert.equal(parseTheme('light'), 'light');
  assert.equal(parseTheme('dark'), 'dark');
  for (const value of [null, 'system', 'Dark', '', 1, undefined])
    assert.equal(parseTheme(value), 'system');
});

void test('System follows the host theme and a choice applies even when it cannot be saved', (context) => {
  const style = { colorScheme: 'unset' };
  const saved = new Map<string, string>();
  let writable = true;
  const storageListeners: ((event: { key: string | null }) => void)[] = [];
  for (const [name, value] of Object.entries({
    window: {
      addEventListener: (
        type: string,
        listener: (event: { key: string | null }) => void,
      ) => {
        if (type === 'storage') storageListeners.push(listener);
      },
    },
    document: { documentElement: { style } },
    localStorage: {
      getItem: (key: string) => saved.get(key) ?? null,
      setItem: (key: string, next: string) => {
        if (!writable) throw new Error('Storage is blocked.');
        saved.set(key, next);
      },
      removeItem: (key: string) => saved.delete(key),
    },
  })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    context.after(() => {
      if (previous === undefined) Reflect.deleteProperty(globalThis, name);
      else Object.defineProperty(globalThis, name, previous);
    });
  }
  context.mock.method(console, 'warn', () => undefined);

  applyTheme();
  watchTheme();
  assert.equal(readTheme(), 'system');
  assert.equal(style.colorScheme, '');
  applyTheme('dark');
  assert.equal(style.colorScheme, 'dark');

  saveTheme('light');
  assert.equal(style.colorScheme, 'light');
  assert.deepEqual([...saved.values()], ['light']);

  saveTheme('system');
  assert.equal(style.colorScheme, 'dark');
  assert.equal(saved.size, 0);

  writable = false;
  saveTheme('dark');
  applyTheme('light');
  assert.equal(readTheme(), 'dark');
  assert.equal(style.colorScheme, 'dark');

  // Another tab's choice applies even when no view is listening.
  writable = true;
  saved.set('ventrilo-theme', 'light');
  for (const listener of storageListeners) listener({ key: 'ventrilo-theme' });
  assert.equal(readTheme(), 'light');
  assert.equal(style.colorScheme, 'light');
  assert.equal(storageListeners.length, 1);
});
