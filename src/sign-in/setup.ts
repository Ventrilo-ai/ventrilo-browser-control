import { z } from 'zod';

/**
 * How this Worker's extension is installed: production links its Chrome Web
 * Store listing; a developer Worker names the unpacked build that pairs with it.
 */
export const extensionInstallSchema = z.union([
  z.strictObject({ store: z.url({ protocol: /^https$/u }) }),
  z.strictObject({ unpacked: z.string().min(1) }),
]);
export type ExtensionInstall = z.infer<typeof extensionInstallSchema>;

export interface SetupLinks {
  readonly mcp: string;
  readonly claude: string;
  /** The documented Plugins entry point; custom server setup still needs a URL. */
  readonly chatgpt: string;
}

export function setupLinks(origin: string): SetupLinks {
  const mcpUrl = `${origin}/mcp`;
  return {
    mcp: mcpUrl,
    claude: `https://claude.ai/customize/connectors?${new URLSearchParams({
      modal: 'add-custom-connector',
      connectorName: 'Ventrilo',
      connectorUrl: mcpUrl,
    }).toString()}`,
    chatgpt: 'https://chatgpt.com/plugins',
  };
}

// Client settings are not observable here; keep every app action available.
export const setupScript = `// Add to ChatGPT also copies the server URL, since ChatGPT can't be pre-filled.
for (const link of document.querySelectorAll('[data-copy-on-open]')) {
  link.addEventListener('click', () => {
    navigator.clipboard.writeText(document.getElementById(link.dataset.copyOnOpen).textContent).catch(() => {});
  });
}
// Each app's steps: one is current, shown beside its screenshot. Opening the
// app from a step moves on, so the next step is waiting when the user returns.
for (const walk of document.querySelectorAll('.walk')) {
  const steps = [...walk.querySelectorAll('.walk-steps > li')];
  const shots = [...walk.querySelectorAll('.walk-shot')];
  const marks = [...walk.querySelectorAll('.walk-progress span')];
  const count = walk.querySelector('.walk-count');
  const back = walk.querySelector('.walk-back');
  const next = walk.querySelector('.walk-next');
  const done = walk.querySelector('.walk-done');
  let current = 0;
  const show = (index) => {
    current = Math.min(Math.max(index, 0), steps.length - 1);
    steps.forEach((step, at) => {
      step.toggleAttribute('data-done', at < current);
      if (at === current) step.setAttribute('aria-current', 'step');
      else step.removeAttribute('aria-current');
      step.querySelector('.walk-body').hidden = at !== current;
      shots[at].hidden = at !== current;
      marks[at].toggleAttribute('data-on', at <= current);
    });
    count.textContent = 'Step ' + (current + 1) + ' of ' + steps.length;
    back.disabled = current === 0;
    next.hidden = current === steps.length - 1;
    done.hidden = !next.hidden;
  };
  steps.forEach((step, at) => {
    step.querySelector('.walk-title').addEventListener('click', () => show(at));
    step.querySelector('a.button')?.addEventListener('click', () => show(at + 1));
  });
  back.addEventListener('click', () => show(current - 1));
  next.addEventListener('click', () => show(current + 1));
}
for (const button of document.querySelectorAll('[data-copy]')) {
  button.addEventListener('click', () => {
    navigator.clipboard.writeText(document.getElementById(button.dataset.copy).textContent).then(
      () => { button.textContent = 'Copied'; },
      () => {},
    );
  });
}
// Swap the guide for the connected panel once a new app has used its access.
// The Monitor's live channel says when something changed. The grant list can
// trail a new connection by a minute, so each signal is followed by a few reads.
const guide = document.getElementById('setup-apps');
const panels = [...document.querySelectorAll('[data-connected]')];
if (panels.length > 0) {
  const usedApps = async () => {
    const response = await fetch('/monitor/connected-apps', { signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error('Connected apps could not load (' + response.status + ').');
    return (await response.json()).apps.filter((app) => !app.revoked && app.lastUsedAt !== null);
  };
  const known = usedApps().then((apps) => new Set(apps.map((app) => app.id)));
  let reading = false;
  known.catch(console.warn);
  let readsLeft = 0;
  let timer;
  const check = async () => {
    clearTimeout(timer);
    if (reading || document.hidden || guide.hidden) return;
    reading = true;
    try {
      const before = await known;
      const app = (await usedApps()).find(({ id }) => !before.has(id));
      if (app) {
        const panel = panels.find((item) => item.dataset.connected === app.redirectHost) ?? panels.at(-1);
        guide.hidden = true;
        panel.hidden = false;
        panel.querySelector('h1').focus();
        live.close();
        return;
      }
    } catch (cause) {
      console.warn(cause);
    } finally {
      reading = false;
    }
    if (readsLeft-- > 0) timer = setTimeout(check, 5000);
  };
  const look = () => {
    readsLeft = 12;
    check();
  };
  document.addEventListener('visibilitychange', look);
  const live = new WebSocket(new URL('/monitor/live', location.href.replace(/^http/, 'ws')));
  live.addEventListener('message', ({ data }) => {
    if (data === '{"type":"changed"}') look();
  });
}
`;
