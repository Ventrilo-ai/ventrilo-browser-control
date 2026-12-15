import assert from 'node:assert/strict';
import { z } from 'zod';
import { execFileSync, fork } from 'node:child_process';
import { X509Certificate, createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Agent, setGlobalDispatcher } from 'undici';
import { fileURLToPath } from 'node:url';
import {
  extensionId,
  onboardingTarget,
} from '../../scripts/extension-defines.ts';
import workerConfig from '../../wrangler.self-host.json' with { type: 'json' };

export const origin = onboardingTarget.serverOrigin;
export const project = 'onboarding-test';

export function localWorker(): {
  spki: string;
  ready(): Promise<void>;
  close(): Promise<void>;
} {
  const dir = mkdtempSync(path.join(tmpdir(), 'ventrilo-onboarding-'));
  const certPath = path.join(dir, 'cert.pem');
  const keyPath = path.join(dir, 'key.pem');
  try {
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-days',
        '1',
        '-subj',
        '/CN=onboarding.example.org',
        '-addext',
        'subjectAltName=DNS:onboarding.example.org',
        '-keyout',
        keyPath,
        '-out',
        certPath,
      ],
      { stdio: 'ignore' },
    );
    const cert = readFileSync(certPath, 'utf8');
    const agent = new Agent({
      connect: {
        ca: cert,
        lookup(host, options, cb) {
          assert.equal(host, new URL(origin).hostname);
          if (options.all) cb(null, [{ address: '127.0.0.1', family: 4 }]);
          else cb(null, '127.0.0.1', 4);
        },
      },
    });
    setGlobalDispatcher(agent);
    const spki = new X509Certificate(cert).publicKey.export({
      type: 'spki',
      format: 'der',
    });
    const config = path.join(dir, 'wrangler.json');
    writeFileSync(
      config,
      JSON.stringify({
        name: 'onboarding-test',
        main: path.resolve('tests/onboarding/worker-entry.ts'),
        compatibility_date: workerConfig.compatibility_date,
        compatibility_flags: workerConfig.compatibility_flags,
        rules: workerConfig.rules,
        kv_namespaces: workerConfig.kv_namespaces,
        durable_objects: workerConfig.durable_objects,
        migrations: workerConfig.migrations,
        vars: {
          MCP_ORIGIN: origin,
          ACCOUNT_DELETION_URL: 'https://chat.example.test/delete-account',
          EXTENSION_ORIGIN:
            'chrome-extension://' + extensionId(onboardingTarget.key),
          EXTENSION_INSTALL: { unpacked: 'dist/onboarding/extension' },
          FIREBASE_PROJECT_ID: project,
          FIREBASE_API_KEY: 'fixture',
          POSTHOG_PROJECT_TOKEN: 'onboarding-fixture',
          BRIDGE_ROUTING_SECRET: 'onboarding-fixture-routing-secret-32b',
          FIREBASE_AUTH_DOMAIN: 'auth.example.test',
          FIREBASE_CHATGPT_PROVIDER: 'oidc.openai',
        },
      }),
    );
    const child = fork(
      fileURLToPath(import.meta.resolve('wrangler')),
      [
        'dev',
        '--local',
        '--config',
        config,
        '--ip',
        '127.0.0.1',
        '--port',
        new URL(origin).port,
        '--local-protocol',
        'https',
        '--https-key-path',
        keyPath,
        '--https-cert-path',
        certPath,
        '--persist-to',
        path.join(dir, 'state'),
        '--inspector-port',
        '0',
      ],
      { execArgv: [], env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } },
    );
    const exited = once(child, 'exit');
    return {
      spki: createHash('sha256').update(spki).digest('base64'),
      async ready() {
        const message = await Promise.race([
          once(child, 'message', { signal: AbortSignal.timeout(30000) }).then(
            (args) => z.string().parse(args[0]),
          ),
          exited.then(([code]) => {
            throw new Error('Local Worker exited: ' + String(code));
          }),
        ]);
        const ready = z
          .object({ event: z.literal('DEV_SERVER_READY'), port: z.number() })
          .parse(JSON.parse(message));
        assert.equal(ready.port, Number(new URL(origin).port));
        const response = await fetch(
          origin + '/.well-known/oauth-authorization-server',
        );
        assert.equal(response.status, 200);
      },
      async close() {
        child.kill();
        await exited;
        await agent.close();
        rmSync(dir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}
