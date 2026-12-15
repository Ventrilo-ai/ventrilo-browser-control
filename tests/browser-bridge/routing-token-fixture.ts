import type { BridgeRoutingKeyring } from '../../src/browser-bridge/routing-token.ts';

export const testRoutingSecret = 'test-bridge-routing-secret-32-bytes!';
export const testRotatedRoutingSecret =
  'rotated-bridge-routing-secret-32-bytes!';

export const testRoutingKeys: BridgeRoutingKeyring = {
  primary: testRoutingSecret,
  previous: [],
};

export const testRotatedRoutingKeys: BridgeRoutingKeyring = {
  primary: testRotatedRoutingSecret,
  previous: [testRoutingSecret],
};

/** Flip the final character of a signed routing token to simulate tampering. */
export function tamperRoutingToken(token: string): string {
  return `${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`;
}
