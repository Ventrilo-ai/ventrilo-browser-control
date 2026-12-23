import { registerHooks } from 'node:module';

// These Worker imports provide assets and a base class unused by the routes
// under test. Run the real sign-in handler and OAuth provider in Node.
async function loadSignIn() {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'cloudflare:workers')
        return {
          shortCircuit: true,
          url: 'data:text/javascript,export class WorkerEntrypoint {}',
        };
      if (
        /^(?:\.\/assets\/[^/]+\.(?:jpg|woff2|svg|txt)|\.\.\/\.\.\/dist\/setup\/[^/]+\.txt)$/u.test(
          specifier,
        )
      )
        return {
          shortCircuit: true,
          url: 'data:text/javascript,export default ""',
        };
      return nextResolve(specifier, context);
    },
  });
  try {
    const { OAuthProvider, getOAuthApi } =
      await import('@cloudflare/workers-oauth-provider');
    const {
      createSignIn,
      browserUninstallPage,
      browserUninstallPageHeaders,
      extensionStoreMeta,
      accessKeySignInPath,
      loopbackPairPath,
      loopbackVerifyServerPath,
      localCliPage,
      localCliPath,
    } = await import('../../src/sign-in/index.ts');
    const { mintLoopbackPairingCode, consumeLoopbackPairingCode } =
      await import('../../src/sign-in/access-key-auth.ts');
    const { consentPageHeaders } = await import('../../src/sign-in/pages.ts');
    return {
      createSignIn,
      browserUninstallPage,
      browserUninstallPageHeaders,
      consentPageHeaders,
      extensionStoreMeta,
      accessKeySignInPath,
      loopbackPairPath,
      loopbackVerifyServerPath,
      localCliPage,
      localCliPath,
      mintLoopbackPairingCode,
      consumeLoopbackPairingCode,
      OAuthProvider,
      getOAuthApi,
    };
  } finally {
    hooks.deregister();
  }
}

export const {
  createSignIn,
  browserUninstallPage,
  browserUninstallPageHeaders,
  consentPageHeaders,
  extensionStoreMeta,
  accessKeySignInPath,
  loopbackPairPath,
  loopbackVerifyServerPath,
  localCliPage,
  localCliPath,
  mintLoopbackPairingCode,
  consumeLoopbackPairingCode,
  OAuthProvider,
  getOAuthApi,
} = await loadSignIn();
