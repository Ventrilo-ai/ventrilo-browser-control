import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

void describe('Worker entry exports for hosted Ops compatibility', () => {
  void it('keeps required Durable Object and WorkerEntrypoint exports in src/main.ts and src/development/main.ts', async () => {
    const mainSource = await readFile('src/main.ts', 'utf8');
    const devSource = await readFile('src/development/main.ts', 'utf8');

    for (const symbol of [
      'AccountBridge',
      'DevelopmentAccountBridge',
      'FeedbackInbox',
      'AccountDeletion',
    ]) {
      assert.match(
        mainSource,
        new RegExp(`\\b${symbol}\\b`, 'u'),
        `src/main.ts must export ${symbol}`,
      );
    }

    for (const symbol of [
      'AccountDeletion',
      'DevelopmentAccountBridge',
      'FeedbackInbox',
    ]) {
      assert.match(
        devSource,
        new RegExp(`\\b${symbol}\\b`, 'u'),
        `src/development/main.ts must re-export ${symbol}`,
      );
    }
  });
});
