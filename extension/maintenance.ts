interface ReloadRequest {
  readonly nonce: string;
  readonly target: string;
  readonly expiresAt: number;
  readonly state: 'ready' | 'consumed';
}

const storageKey = 'ventrilo-maintenance-request';
const lifetimeMs = 300_000;

function reloadButton(): HTMLButtonElement {
  const button = document.getElementById('reload');
  if (!(button instanceof HTMLButtonElement))
    throw new Error('The maintenance control is unavailable.');
  return button;
}

function show(state: string, detail: string): void {
  const button = reloadButton();
  button.disabled = true;
  button.onclick = null;
  document.title = `Ventrilo maintenance ${state}: ${detail}`;
  const status = document.getElementById('status');
  if (status === null)
    throw new Error('The maintenance status is unavailable.');
  status.textContent = `${state}: ${detail}`;
}

function requestOf(value: unknown): ReloadRequest {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    Object.keys(value).length !== 4 ||
    !('nonce' in value) ||
    typeof value.nonce !== 'string' ||
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(value.nonce) ||
    !('target' in value) ||
    typeof value.target !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(value.target) ||
    !('expiresAt' in value) ||
    typeof value.expiresAt !== 'number' ||
    !Number.isSafeInteger(value.expiresAt) ||
    !('state' in value) ||
    (value.state !== 'ready' && value.state !== 'consumed')
  )
    throw new Error('The packaged reload request is invalid.');
  return {
    nonce: value.nonce,
    target: value.target,
    expiresAt: value.expiresAt,
    state: value.state,
  };
}

function currentRequest(): ReloadRequest {
  const encoded = localStorage.getItem(storageKey);
  if (encoded === null)
    throw new Error('Preview this target before requesting reload.');
  const value: unknown = JSON.parse(encoded);
  const request = requestOf(value);
  const remaining = request.expiresAt - Date.now();
  if (request.state !== 'ready' || remaining <= 0 || remaining > lifetimeMs)
    throw new Error(
      'The reload request was consumed or expired. Preview a new request.',
    );
  return request;
}

async function run(): Promise<void> {
  const invocationUrl = location.href;
  if (
    window.top !== window ||
    location.protocol !== 'chrome-extension:' ||
    location.hostname !== chrome.runtime.id ||
    location.pathname !== '/maintenance.html' ||
    location.search !== ''
  )
    throw new Error('Maintenance requires the original extension page.');
  const fragment = new URLSearchParams(location.hash.slice(1));
  if ([...fragment].length === 0) {
    show(
      'ready',
      `${chrome.runtime.id}; preview required; no reload requested`,
    );
    return;
  }
  if ([...fragment].length !== 1)
    throw new Error('Use one preview target or one reload nonce.');
  await navigator.locks.request(
    'ventrilo-maintenance',
    { ifAvailable: true },
    async (lock) => {
      if (lock === null)
        throw new Error('Another maintenance request is active.');
      const target = fragment.get('preview');
      if (target !== null) {
        if (!/^[a-f0-9]{64}$/u.test(target))
          throw new Error(
            'Preview requires the operator-associated artifact SHA-256.',
          );
        const request: ReloadRequest = {
          nonce: crypto.randomUUID(),
          target,
          expiresAt: Date.now() + lifetimeMs,
          state: 'ready',
        };
        localStorage.setItem(storageKey, JSON.stringify(request));
        show(
          'ready',
          `target ${target.slice(0, 12)}; nonce ${request.nonce}; expires ${String(request.expiresAt)}`,
        );
        const button = reloadButton();
        button.disabled = false;
        button.onclick = () => {
          location.hash = new URLSearchParams({
            reload: request.nonce,
          }).toString();
        };
        return;
      }
      const nonce = fragment.get('reload');
      const request = currentRequest();
      if (nonce !== request.nonce)
        throw new Error('The reload nonce does not match.');
      const deadline = Promise.withResolvers<never>();
      const timer = setTimeout(() => {
        deadline.reject(
          new Error('The offscreen check timed out. Reload was not requested.'),
        );
      }, 3000);
      let contexts: chrome.runtime.ExtensionContext[];
      try {
        contexts = await Promise.race([
          chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] }),
          deadline.promise,
        ]);
      } finally {
        clearTimeout(timer);
      }
      if (contexts.length !== 0)
        throw new Error(
          'An offscreen document is active. Reload was not requested.',
        );
      // Re-read after the await. Consume durably before calling reload so a
      // surviving tab/URL or uncertain native action cannot auto-repeat it.
      const current = currentRequest();
      if (
        location.href !== invocationUrl ||
        current.nonce !== request.nonce ||
        current.target !== request.target ||
        current.expiresAt !== request.expiresAt
      )
        throw new Error('The reload request changed.');
      localStorage.setItem(
        storageKey,
        JSON.stringify({ ...current, state: 'consumed' }),
      );
      history.replaceState(null, '', location.pathname);
      show(
        'requested',
        `target ${current.target.slice(0, 12)}; completion unverified`,
      );
      chrome.runtime.reload();
    },
  );
}

function start(): void {
  void run().catch((cause: unknown) => {
    const detail = cause instanceof Error ? cause.message : String(cause);
    show('refused', detail);
    console.error(new Error('Extension maintenance failed.', { cause }));
  });
}

window.addEventListener('hashchange', start);
start();
