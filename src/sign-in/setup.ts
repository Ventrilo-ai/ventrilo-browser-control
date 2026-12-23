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
export const setupScript = `const copy = (id) => navigator.clipboard.writeText(document.getElementById(id).textContent);
for (const button of document.querySelectorAll('[data-copy]')) {
  button.addEventListener('click', () => {
    copy(button.dataset.copy).then(() => {
      button.dataset.copied = '';
      setTimeout(() => delete button.dataset.copied, 2000);
    }, console.warn);
  });
}
for (const link of document.querySelectorAll('[data-copy-on-open]')) {
  link.addEventListener('click', () => { copy(link.dataset.copyOnOpen).catch(console.warn); });
}
// The guide shows one step, or the connected panel once an app has used its access.
const guide = document.querySelector('.setup #setup-apps');
if (guide) {
  const rail = guide.querySelector('.rail');
  const steps = [...guide.querySelectorAll('[data-step]')];
  const panels = [...guide.querySelectorAll('[data-connected]')];
  const switcher = document.querySelector('.switch');
  const choices = [...guide.querySelectorAll('[name=setup-app]')];
  const lists = [...rail.querySelectorAll('ol')];
  const total = lists[0].children.length;
  let app = choices.find((choice) => choice.checked).value;
  let current = 0;
  let panel = null;
  let finishing = false;
  let reading = false;
  let readsLeft = 0;
  let timer;
  const report = (text) => {
    for (const status of guide.querySelectorAll('.finish-status')) status.textContent = text;
  };
  const resetFinish = () => {
    finishing = false;
    report('');
  };
  const render = () => {
    for (const step of steps)
      step.hidden = panel !== null || Number(step.dataset.step) !== current || (step.dataset.app ?? app) !== app;
    for (const item of panels) item.hidden = item !== panel;
    for (const list of lists) {
      list.hidden = list.dataset.app !== app;
      [...list.children].forEach((item, at) => {
        item.toggleAttribute('data-done', panel !== null || at < current);
        if (panel === null && at === current) item.setAttribute('aria-current', 'step');
        else item.removeAttribute('aria-current');
      });
    }
    // An app this page does not guide has no steps to show.
    rail.hidden = panel?.dataset.connected === '';
    const done = panel ? total : current + 1;
    rail.querySelector('[role=status]').textContent = panel ? total + ' of ' + total + ' complete' : 'Step ' + done + ' of ' + total;
    rail.querySelector('.progress').style.setProperty('--done', (done / total) * 100 + '%');
    for (const name of guide.querySelectorAll('.app-name')) name.textContent = app;
    for (const choice of choices) choice.checked = choice.value === app;
    switcher.hidden = panel === null && current === 0;
    for (const button of switcher.children) button.setAttribute('aria-pressed', String(button.dataset.app === app));
  };
  const show = (index, shownPanel = null) => {
    resetFinish();
    current = index;
    panel = shownPanel;
    render();
    (panel ?? steps.find((step) => !step.hidden)).querySelector('h1').focus();
  };
  for (const choice of choices) choice.addEventListener('change', () => {
    app = choice.value;
    resetFinish();
    render();
  });
  for (const button of switcher.children) button.addEventListener('click', () => {
    app = button.dataset.app;
    if (panel) show(1);
    else {
      resetFinish();
      render();
    }
  });
  for (const list of lists)
    [...list.children].forEach((item, at) => item.firstElementChild.addEventListener('click', () => show(at)));
  for (const step of steps) {
    const at = Number(step.dataset.step);
    step.querySelector('.back')?.addEventListener('click', () => show(at - 1));
    step.querySelector('.next')?.addEventListener('click', () => show(at + 1));
    // Opening the app moves on, so the next step is waiting when the user returns.
    step.querySelector('[target=_blank]')?.addEventListener('click', () => show(at + 1));
    step.querySelector('.finish')?.addEventListener('click', () => {
      finishing = true;
      report('Checking…');
      look();
    });
  }
  render();

  // The Monitor's live channel says when something changed. The grant list can
  // trail a new connection by a minute, so each signal is followed by a few reads.
  const usedApps = async () => {
    const response = await fetch('/monitor/connected-apps', { signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error('Connected apps could not load (' + response.status + ').');
    return (await response.json()).apps.filter((item) => !item.revoked && (item.lastUsedAt !== null || item.exchanged === true));
  };
  let known = null;
  let knownRead = null;
  const readKnown = () => {
    if (known !== null) return Promise.resolve(known);
    if (knownRead === null) {
      knownRead = usedApps()
        .then((apps) => {
          known = new Set(apps.map(({ id }) => id));
          return known;
        })
        .catch((cause) => {
          knownRead = null;
          throw cause;
        });
    }
    return knownRead;
  };
  const check = async () => {
    clearTimeout(timer);
    if (reading || document.hidden || guide.hidden || panel) return;
    reading = true;
    try {
      const hadBaseline = known !== null;
      const before = await readKnown();
      const apps = hadBaseline ? await usedApps() : null;
      const chosen = panels.find((item) => item.dataset.app === app)?.dataset.connected;
      const list = apps ?? (finishing ? await usedApps() : []);
      const connected = list.find(({ id }) => !before.has(id))
        ?? (finishing ? list.find(({ redirectHost }) => redirectHost === chosen) : undefined);
      if (connected) {
        before.add(connected.id);
        const next = panels.find((item) => item.dataset.connected === connected.redirectHost) ?? panels.at(-1);
        app = next.dataset.app ?? app;
        show(total - 1, next);
        return;
      }
      if (finishing) report('Not connected yet. Finish the steps in ' + app + '. This page updates when it connects.');
    } catch (cause) {
      console.warn(cause);
      if (finishing) report('Could not check the connection. Reload this page to try again.');
    } finally {
      reading = false;
    }
    if (readsLeft-- > 0) timer = setTimeout(check, 5000);
  };
  const look = () => {
    readsLeft = 12;
    check();
  };
  let watching = false;
  const startWatching = () => {
    if (watching || guide.hidden) return;
    watching = true;
    readKnown().catch(console.warn);
    document.addEventListener('visibilitychange', look);
    try {
      const live = new WebSocket(new URL('/monitor/live', location.href.replace(/^http/, 'ws')));
      live.addEventListener('message', ({ data }) => {
        if (data === '{"type":"changed"}') look();
      });
    } catch (cause) {
      console.warn(cause);
    }
  };
  startWatching();
  if (!watching) {
    const observer = new MutationObserver(() => {
      if (!guide.hidden) {
        observer.disconnect();
        startWatching();
      }
    });
    observer.observe(guide, { attributes: true, attributeFilter: ['hidden'] });
  }
}
`;
