import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { z } from 'zod';

// Chrome driven over the DevTools protocol, attached only to the eval
// extension's service worker. Playwright attaches to every page, and an
// attached page reports itself visible, so a background tab would never be
// hidden. Here pages are reached only through the extension's own APIs.

export interface EvalChrome {
  /** Evaluates an expression in the service worker and returns its value. */
  readonly evaluate: (expression: string) => Promise<unknown>;
  readonly close: () => Promise<void>;
}

const messageSchema = z.object({
  id: z.number().optional(),
  result: z.record(z.string(), z.unknown()).optional(),
  error: z.object({ message: z.string() }).optional(),
});
const targetsSchema = z.object({
  targetInfos: z.array(
    z.object({ targetId: z.string(), type: z.string(), url: z.string() }),
  ),
});
const attachedSchema = z.object({ sessionId: z.string() });
const evaluationSchema = z.object({
  result: z.object({ value: z.unknown() }),
  exceptionDetails: z
    .object({
      text: z.string(),
      exception: z.object({ description: z.string().optional() }).optional(),
    })
    .optional(),
});

export async function launchChrome(options: {
  readonly chrome: string;
  readonly extension: string;
  readonly dpr: number;
  readonly headed: boolean;
  readonly windowHeight?: number;
}): Promise<EvalChrome> {
  const profile = await mkdtemp(join(tmpdir(), 'capture-paths-'));
  const child: ChildProcess = spawn(
    options.chrome,
    [
      `--user-data-dir=${profile}`,
      '--remote-debugging-port=0',
      '--no-first-run',
      '--no-default-browser-check',
      // A fresh macOS test profile must not wait for a system keychain prompt.
      ...(process.platform === 'darwin' ? ['--use-mock-keychain'] : []),
      '--disable-search-engine-choice-screen',
      `--disable-extensions-except=${options.extension}`,
      `--load-extension=${options.extension}`,
      `--window-size=1280,${String(options.windowHeight ?? 900)}`,
      `--force-device-scale-factor=${String(options.dpr)}`,
      // A screen large enough to resize the window on, at any scale.
      ...(options.headed
        ? []
        : [
            '--headless=new',
            `--screen-info={0,0 ${String(1920 * options.dpr)}x${String(1200 * options.dpr)}}`,
          ]),
      // Chrome refuses to run as root with its sandbox (containers).
      ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []),
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  const endpoint = await new Promise<string>((resolve, reject) => {
    let buffered = '';
    const timer = setTimeout(() => {
      reject(
        new Error(
          `Chrome did not report a DevTools endpoint: ${buffered.slice(-500)}`,
        ),
      );
    }, 20_000);
    child.stderr?.on('data', (chunk: Buffer) => {
      buffered += chunk.toString();
      const match = /DevTools listening on (ws:\/\/\S+)/u.exec(buffered);
      if (match?.[1] !== undefined) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(
        new Error(`Chrome exited (${String(code)}): ${buffered.slice(-500)}`),
      );
    });
  });
  const socket = new WebSocket(endpoint);
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener(
      'open',
      () => {
        resolve();
      },
      { once: true },
    );
    socket.addEventListener(
      'error',
      () => {
        reject(new Error('DevTools socket failed.'));
      },
      { once: true },
    );
  });
  let nextId = 0;
  const pending = new Map<
    number,
    {
      resolve: (value: Record<string, unknown>) => void;
      reject: (error: Error) => void;
    }
  >();
  socket.addEventListener('message', (event) => {
    const message = messageSchema.parse(JSON.parse(String(event.data)));
    if (message.id === undefined) return;
    const waiter = pending.get(message.id);
    pending.delete(message.id);
    if (message.error !== undefined)
      waiter?.reject(new Error(message.error.message));
    else waiter?.resolve(message.result ?? {});
  });
  function send(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<Record<string, unknown>> {
    const id = ++nextId;
    socket.send(
      JSON.stringify({
        id,
        method,
        params,
        ...(sessionId === undefined ? {} : { sessionId }),
      }),
    );
    return new Promise((resolve, reject) =>
      pending.set(id, { resolve, reject }),
    );
  }

  let session: string | undefined;
  const deadline = Date.now() + 15_000;
  while (session === undefined && Date.now() < deadline) {
    const { targetInfos } = targetsSchema.parse(
      await send('Target.getTargets'),
    );
    const worker = targetInfos.find(
      (target) =>
        target.type === 'service_worker' &&
        target.url.endsWith('/service-worker.js'),
    );
    if (worker !== undefined) {
      const attached = attachedSchema.parse(
        await send('Target.attachToTarget', {
          targetId: worker.targetId,
          flatten: true,
        }),
      );
      session = attached.sessionId;
    } else await new Promise((resolve) => setTimeout(resolve, 200));
  }
  if (session === undefined)
    throw new Error('The eval extension service worker did not start.');
  const workerSession = session;

  async function evaluate(expression: string): Promise<unknown> {
    const reply = evaluationSchema.parse(
      await send(
        'Runtime.evaluate',
        { expression, awaitPromise: true, returnByValue: true },
        workerSession,
      ),
    );
    if (reply.exceptionDetails !== undefined)
      throw new Error(
        reply.exceptionDetails.exception?.description ??
          reply.exceptionDetails.text,
      );
    return reply.result.value;
  }
  let ready = false;
  for (let attempt = 0; attempt < 50 && !ready; attempt++) {
    ready = (await evaluate('globalThis.ventriloPaths !== undefined')) === true;
    if (!ready) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!ready) {
    child.kill('SIGKILL');
    throw new Error(
      'The eval worker started without its API; build it with pnpm build:eval.',
    );
  }

  return {
    evaluate,
    close: async () => {
      socket.close();
      child.kill('SIGKILL');
      await new Promise((resolve) => setTimeout(resolve, 300));
      await rm(profile, { recursive: true, force: true }).catch(
        () => undefined,
      );
    },
  };
}
