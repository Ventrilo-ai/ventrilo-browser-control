import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';

import {
  chromium,
  type BrowserContext,
  type Page,
  type Worker,
} from 'playwright';

import type { FidelityCapture } from './contract.ts';
import { viewState, type ViewState } from './view-state.ts';

export const viewport = { width: 1280, height: 900 } as const;
const navigationTimeoutMs = 45_000;

export interface EvalBrowser {
  readonly context: BrowserContext;
  readonly page: Page;
  readonly ventrilo: Worker;
  // The eval extension's hit-test page (action accuracy).
  readonly hit: Page;
}

/**
 * Launches Chrome with the fidelity-eval extension (and any extra unpacked
 * extensions) and one page at 1280x900, device pixel ratio 1.
 */
export async function launch(options: {
  readonly chrome: string;
  readonly profileRoot: string;
  readonly extensions: readonly string[];
  readonly headless: boolean;
}): Promise<EvalBrowser> {
  const list = options.extensions.join(',');
  const context = await chromium.launchPersistentContext(
    await mkdtemp(join(options.profileRoot, 'profile-')),
    {
      executablePath: options.chrome,
      headless: options.headless,
      viewport,
      deviceScaleFactor: 1,
      // Match the offscreen renderer, which uses the browser's system theme.
      colorScheme: null,
      args: [`--disable-extensions-except=${list}`, `--load-extension=${list}`],
    },
  );
  const deadline = Date.now() + 10_000;
  let ventrilo: Worker | undefined;
  while (ventrilo === undefined && Date.now() < deadline) {
    for (const worker of context.serviceWorkers())
      if (
        await worker.evaluate(() => globalThis.ventriloFidelity !== undefined)
      )
        ventrilo = worker;
    if (ventrilo === undefined)
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
  }
  if (ventrilo === undefined) {
    await context.close();
    throw new Error(
      'The fidelity-eval extension service worker did not start.',
    );
  }
  const page = context.pages()[0] ?? (await context.newPage());
  const hit = await context.newPage();
  await hit.goto(new URL('hit.html', ventrilo.url()).href);
  await page.bringToFront();
  return { context, page, ventrilo, hit };
}

export type Visit =
  | {
      readonly status: 'ready';
      readonly loaded: boolean;
      readonly title: string;
    }
  | { readonly status: 'blocked'; readonly reason: string };

const botCheck =
  /just a moment|access denied|attention required|are you a robot|captcha|verify you are (?:a )?human|unusual traffic|request blocked|pardon our interruption|click the button to continue|enable javascript and cookies/iu;

/** Loads a site and waits briefly for it to settle; bot checks are blocked. */
export async function visit(page: Page, url: string): Promise<Visit> {
  const response = await page.goto(url, {
    waitUntil: 'domcontentloaded',
    timeout: navigationTimeoutMs,
  });
  if (response === null) return { status: 'blocked', reason: 'No response.' };
  if (response.status() >= 400)
    return { status: 'blocked', reason: `HTTP ${String(response.status())}` };
  const loaded = await page
    .waitForLoadState('load', { timeout: 15_000 })
    .then(() => true)
    .catch(() => false);
  await page
    .waitForLoadState('networkidle', { timeout: 5_000 })
    .catch(() => undefined);
  await page.waitForTimeout(1_500);
  const title = await page.title();
  const text = await page.evaluate(() =>
    document.documentElement.innerText.slice(0, 2_000),
  );
  if (botCheck.test(title) || (text.length < 600 && botCheck.test(text)))
    return {
      status: 'blocked',
      reason: `Bot check: ${title || text.slice(0, 80)}`,
    };
  return { status: 'ready', loaded, title };
}

/** Scrolls the top document and reports the regions every comparison masks. */
export async function scrollTo(page: Page, y: number): Promise<ViewState> {
  await page.evaluate((top) => {
    window.scrollTo({ top, left: 0, behavior: 'instant' });
  }, y);
  await page.waitForTimeout(y === 0 ? 300 : 1_000);
  return page.evaluate(viewState);
}

/** A screenshot of the live viewport, as the browser itself paints it. */
export async function shoot(page: Page): Promise<Buffer> {
  return page.screenshot({ type: 'png', scale: 'css', animations: 'allow' });
}

/** Ventrilo's synthetic image of the same tab through Capture's see_page path. */
export async function ventriloSee(worker: Worker): Promise<FidelityCapture> {
  return worker.evaluate(() => {
    const api = globalThis.ventriloFidelity;
    if (api === undefined) throw new Error('Fidelity eval API is missing.');
    return api.see();
  });
}
