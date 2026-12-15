import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { signInReturn } from '../../src/sign-in/return-to.ts';

const origin = 'https://mcp.ventrilo.ai';
const signInPage = `${origin}/signin`;

void describe('sign-in return destination', () => {
  void it('keeps same-origin paths and queries', () => {
    for (const value of [
      '/setup',
      '/authorize?client_id=x&state=y',
      '/monitor/?account_stamp=account-a&settings=account',
    ]) {
      const destination = new URL(signInReturn(value, origin), signInPage);
      assert.equal(destination.href, `${origin}${value}`);
    }
  });

  void it('keeps leading slashes in a normalized path on the configured origin', () => {
    const destination = new URL(
      signInReturn('/account/..//setup?step=connect#details', origin),
      signInPage,
    );
    assert.equal(destination.href, `${origin}//setup?step=connect`);
  });

  void it('returns to the configured monitor for missing, invalid, or off-origin inputs', () => {
    const alternateSignInPage = 'https://preview.example.test/signin';
    for (const value of [
      null,
      '',
      '//',
      'https://evil.example/',
      '//evil.example/',
      '/\\evil.example/',
      '\\/evil.example/',
      '/\t/evil.example/',
      '/\n/evil.example/',
      '/\r/evil.example/',
      ' /setup',
      'javascript:alert(1)',
    ]) {
      const destination = new URL(
        signInReturn(value, origin),
        alternateSignInPage,
      );
      assert.equal(destination.href, `${origin}/monitor/`, String(value));
    }
  });
});
