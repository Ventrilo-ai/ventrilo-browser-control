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
`;
