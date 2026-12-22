/**
 * Shared browser-safe controller for both the no-login hosted `/local-cli` page
 * and the extension-bundled `local-cli.html` fallback page.
 */
import type {
  LocalCliActionOutcome,
  LocalCliStatus,
} from './local-cli-contracts.ts';

export interface LocalCliControlsCopy {
  readonly disabledSummary: string;
  readonly stoppedSummary: string;
  readonly connectedSummary: string;
  readonly waitingSummary: string;
  readonly enabledWithoutHostAnnouncement: string;
  readonly missingResponseError: string;
}

export interface LocalCliControlsTransport {
  readonly loadStatus: () => Promise<LocalCliStatus | null>;
  /** Called synchronously inside the click handler to preserve Chrome user gesture. */
  readonly onEnable: () => Promise<LocalCliActionOutcome | null>;
  readonly onResume: () => Promise<LocalCliActionOutcome | null>;
  readonly onDisable: () => Promise<LocalCliActionOutcome | null>;
  readonly copy: LocalCliControlsCopy;
  readonly subscribe?: (refresh: (announceChange: boolean) => void) => void;
  readonly onInitialStatus?: (
    status: LocalCliStatus | null,
    buttons: { readonly enableButton: HTMLButtonElement },
  ) => void;
  /** Called after every non-busy status render, including post-install focus refreshes. */
  readonly onStatus?: (
    status: LocalCliStatus | null,
    controls: {
      readonly enableButton: HTMLButtonElement;
      readonly triggerEnable: () => void;
    },
  ) => void;
  /** Optional status poll interval in ms while waiting for the host or extension reload. */
  readonly pollIntervalMs?: number;
  /** Optional finite poll budget before stopping automatic retries. */
  readonly maxPollAttempts?: number;
}

// Accessible copy button with Invoker Commands (`command="--copy"` + `commandfor`)
// and a single fallback listener when CommandEvent is unavailable.
const copyTimers = new WeakMap<HTMLButtonElement, number>();
let lastCopyAnnouncement = '';

function reportCopy(button: HTMLButtonElement, ok: boolean): void {
  const bubble = button.nextElementSibling;
  const existing = copyTimers.get(button);
  if (existing !== undefined) clearTimeout(existing);
  button.removeAttribute('data-copied');
  button.removeAttribute('data-failed');
  let message = ok ? 'Copied' : 'Copy failed';
  if (message === lastCopyAnnouncement) message += '\u00A0';
  lastCopyAnnouncement = message;
  if (bubble instanceof HTMLElement) bubble.textContent = '';
  button.getBoundingClientRect();
  button.setAttribute(ok ? 'data-copied' : 'data-failed', '');
  requestAnimationFrame(() => {
    if (bubble instanceof HTMLElement) bubble.textContent = message;
  });
  const timer = window.setTimeout(() => {
    button.removeAttribute('data-copied');
    button.removeAttribute('data-failed');
    if (bubble instanceof HTMLElement) bubble.textContent = '';
  }, 2_000);
  copyTimers.set(button, timer);
}

async function copyTarget(
  button: HTMLButtonElement,
  target: HTMLElement,
): Promise<void> {
  const text = target.innerText.trim();
  if (text === '') return;
  try {
    await navigator.clipboard.writeText(text);
    reportCopy(button, true);
  } catch {
    reportCopy(button, false);
  }
}

export function wireCopyCommands(): void {
  if ('CommandEvent' in window) {
    document.addEventListener(
      'command',
      (event) => {
        const command: unknown = Reflect.get(event, 'command');
        const source: unknown = Reflect.get(event, 'source');
        if (
          command === '--copy' &&
          source instanceof HTMLButtonElement &&
          event.target instanceof HTMLElement
        ) {
          void copyTarget(source, event.target);
        }
      },
      true,
    );
    return;
  }
  document.addEventListener('click', (event) => {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest('button[command="--copy"]');
    if (!(button instanceof HTMLButtonElement)) return;
    const targetId = button.getAttribute('commandfor');
    if (targetId === null || targetId === '') return;
    const target = document.getElementById(targetId);
    if (target instanceof HTMLElement) void copyTarget(button, target);
  });
}

function describeStatus(
  status: LocalCliStatus,
  copy: LocalCliControlsCopy,
): {
  readonly badgeText: string;
  readonly tone: string;
  readonly summary: string;
} {
  const { granted, optional, connected, stopped } = status;
  let badgeText = 'Disabled';
  let tone = 'off';
  let summary = copy.disabledSummary;
  if (granted && stopped) {
    badgeText = 'Stopped in Chrome';
    tone = 'warn';
    summary = copy.stoppedSummary;
  } else if (granted && connected) {
    badgeText = 'Enabled & connected';
    tone = 'on';
    summary = copy.connectedSummary;
  } else if (granted) {
    badgeText = 'Enabled (waiting for local host)';
    tone = 'warn';
    summary = copy.waitingSummary;
  }
  if (!optional && granted) {
    summary +=
      ' (Built-in permission on the unpacked local developer extension.)';
  }
  return { badgeText, tone, summary };
}

export function mountLocalCliControls(
  transport: LocalCliControlsTransport,
): void {
  wireCopyCommands();

  const checking = document.getElementById('local-cli-checking');
  const installSection = document.getElementById('local-cli-install');
  const controlsSection = document.getElementById('local-cli-controls');
  const badge = document.getElementById('local-cli-badge');
  const summary = document.getElementById('local-cli-summary');
  const next = document.getElementById('local-cli-next');
  const nextTitle = document.getElementById('local-cli-next-title');
  const checkProfile = document.getElementById('local-cli-check-profile');
  const command = document.getElementById('local-cli-command');
  const enableRaw = document.getElementById('local-cli-enable');
  const resumeRaw = document.getElementById('local-cli-resume');
  const disableRaw = document.getElementById('local-cli-disable');
  const feedback = document.getElementById('local-cli-feedback');
  const errorBox = document.getElementById('local-cli-error');

  if (
    !(enableRaw instanceof HTMLButtonElement) ||
    !(resumeRaw instanceof HTMLButtonElement) ||
    !(disableRaw instanceof HTMLButtonElement)
  ) {
    return;
  }
  const enableButton = enableRaw;
  const resumeButton = resumeRaw;
  const disableButton = disableRaw;

  let busy = false;
  let current: LocalCliStatus | null = null;
  let lastAnnouncement = '';
  let lastErrorAnnouncement = '';
  let refreshSeq = 0;
  let pollTimer: number | undefined;
  let pollAttempts = 0;
  let reconnectNullReplies = 0;
  let awaitingExtensionReconnect = false;
  const pollIntervalMs = transport.pollIntervalMs ?? 1_500;
  const maxPollAttempts = transport.maxPollAttempts ?? 20;
  const maxReconnectNullReplies = 3;

  function clearPollTimer(): void {
    if (pollTimer !== undefined) {
      clearTimeout(pollTimer);
      pollTimer = undefined;
    }
  }

  function shouldPoll(): boolean {
    if (document.visibilityState === 'hidden') return false;
    if (pollAttempts >= maxPollAttempts) return false;
    if (awaitingExtensionReconnect) return true;
    return (
      current !== null &&
      current.granted &&
      !current.connected &&
      !current.stopped
    );
  }

  function schedulePollIfNeeded(): void {
    clearPollTimer();
    if (!shouldPoll()) return;
    pollTimer = window.setTimeout(() => {
      pollTimer = undefined;
      if (!shouldPoll()) return;
      pollAttempts += 1;
      void refreshStatus(false, { clearError: true });
    }, pollIntervalMs);
  }

  function announce(message: string): void {
    if (feedback === null) return;
    let next = message;
    if (next !== '' && next === lastAnnouncement) next += '\u00A0';
    lastAnnouncement = next;
    feedback.textContent = next;
  }

  function showError(message: string): void {
    if (errorBox === null) return;
    let next = message;
    if (next !== '' && next === lastErrorAnnouncement) next += '\u00A0';
    if (next !== '') lastErrorAnnouncement = next;
    errorBox.textContent = next;
  }

  function render(): void {
    if (checking !== null) checking.hidden = true;
    if (current === null) {
      if (installSection !== null) installSection.hidden = false;
      if (controlsSection !== null) controlsSection.hidden = true;
      return;
    }
    if (installSection !== null) installSection.hidden = true;
    if (controlsSection !== null) controlsSection.hidden = false;

    const view = describeStatus(current, transport.copy);
    if (badge !== null) {
      badge.textContent = view.badgeText;
      badge.dataset['tone'] = view.tone;
    }
    if (summary !== null) summary.textContent = view.summary;

    if (next && nextTitle && checkProfile && command) {
      next.hidden = !current.granted || current.stopped;
      checkProfile.hidden = !current.connected;
      nextTitle.textContent = current.connected
        ? 'Check the connected profile'
        : 'Install the local host once';
      command.textContent = current.connected
        ? 'npx -y @ventrilo-ai/browser-control tabs'
        : 'npx -y @ventrilo-ai/browser-control init --no-open';
    }

    enableButton.hidden = current.granted;
    resumeButton.hidden = !(current.granted && current.stopped);
    disableButton.hidden = !(current.granted && current.optional);
    enableButton.disabled = busy;
    resumeButton.disabled = busy;
    disableButton.disabled = busy;
  }

  async function refreshStatus(
    announceChange = false,
    options: { readonly clearError?: boolean } = {},
  ): Promise<void> {
    const seq = ++refreshSeq;
    const clearError = options.clearError ?? true;
    let loaded: LocalCliStatus | null;
    try {
      loaded = await transport.loadStatus();
    } catch (cause: unknown) {
      if (seq !== refreshSeq) return;
      if (checking !== null) checking.hidden = true;
      if (current === null) {
        if (badge !== null) {
          badge.textContent = 'Unavailable';
          badge.dataset['tone'] = 'warn';
        }
        if (summary !== null) {
          summary.textContent = 'Could not check Chrome permission state.';
        }
      }
      showError(
        cause instanceof Error
          ? cause.message
          : transport.copy.missingResponseError,
      );
      schedulePollIfNeeded();
      return;
    }
    if (seq !== refreshSeq) return;
    if (loaded === null && awaitingExtensionReconnect && current !== null) {
      reconnectNullReplies += 1;
      if (
        reconnectNullReplies <= maxReconnectNullReplies &&
        pollAttempts < maxPollAttempts
      ) {
        schedulePollIfNeeded();
        return;
      }
      awaitingExtensionReconnect = false;
    } else {
      reconnectNullReplies = 0;
    }
    const previous = current;
    current = loaded;
    if (current !== null && current.granted && current.connected) {
      awaitingExtensionReconnect = false;
      pollAttempts = 0;
    } else if (current !== null && (!current.granted || current.stopped)) {
      pollAttempts = 0;
    }
    if (clearError && current !== null) showError('');
    render();
    if (current?.granted && current.stopped) {
      if (announceChange || previous?.stopped === false)
        announce('Local CLI is currently stopped in Chrome.');
    } else if (
      current?.granted &&
      current.connected &&
      previous !== null &&
      (!previous.connected || previous.stopped)
    ) {
      announce('Local CLI enabled and connected.');
    } else if (announceChange && current !== null) {
      announce(
        current.granted
          ? 'Local CLI access is enabled.'
          : 'Local CLI access is disabled.',
      );
    }
    schedulePollIfNeeded();
    if (!busy) {
      transport.onStatus?.(current, {
        enableButton,
        triggerEnable: () => {
          runAction(transport.onEnable);
        },
      });
    }
  }

  function handleOutcome(outcome: LocalCliActionOutcome | null): boolean {
    if (outcome === null) {
      showError(transport.copy.missingResponseError);
      return true;
    }
    switch (outcome.status) {
      case 'enabled':
        awaitingExtensionReconnect = !outcome.connected;
        reconnectNullReplies = 0;
        pollAttempts = 0;
        announce(
          outcome.connected
            ? 'Local CLI enabled and connected.'
            : transport.copy.enabledWithoutHostAnnouncement,
        );
        return false;
      case 'disabled':
        awaitingExtensionReconnect = false;
        reconnectNullReplies = 0;
        pollAttempts = 0;
        announce('Local CLI disabled and disconnected.');
        return false;
      case 'denied':
        awaitingExtensionReconnect = false;
        reconnectNullReplies = 0;
        announce(
          'Chrome permission prompt was dismissed. Local CLI stays off.',
        );
        return false;
      case 'required':
        announce(
          'Local CLI permission is built into the unpacked local extension and cannot be disabled here.',
        );
        return false;
      case 'opened-extension-page':
        awaitingExtensionReconnect = true;
        reconnectNullReplies = 0;
        pollAttempts = 0;
        announce(
          'Opened the Ventrilo extension confirmation tab. Click Enable Local CLI there to approve Chrome’s permission prompt, then return here.',
        );
        return false;
      case 'failed':
        awaitingExtensionReconnect = false;
        reconnectNullReplies = 0;
        showError(
          outcome.error ?? 'Could not update Local CLI access. Try again.',
        );
        return true;
    }
  }

  function runAction(
    action: () => Promise<LocalCliActionOutcome | null>,
  ): void {
    if (busy) return;
    busy = true;
    showError('');
    render();
    // Invoke `action()` synchronously on this click tick before awaiting so
    // `chrome.permissions.request()` retains Chrome's user gesture.
    void action()
      .then(async (outcome) => {
        const errored = handleOutcome(outcome);
        await refreshStatus(false, { clearError: !errored });
      })
      .catch((cause: unknown) => {
        showError(
          cause instanceof Error
            ? cause.message
            : 'Could not update Local CLI access. Try again.',
        );
      })
      .finally(() => {
        busy = false;
        render();
      });
  }

  enableButton.addEventListener('click', () => {
    runAction(transport.onEnable);
  });
  resumeButton.addEventListener('click', () => {
    runAction(transport.onResume);
  });
  disableButton.addEventListener('click', () => {
    runAction(transport.onDisable);
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      pollAttempts = 0;
      void refreshStatus(false);
    } else {
      clearPollTimer();
    }
  });
  window.addEventListener('focus', () => {
    pollAttempts = 0;
    void refreshStatus(false);
  });
  window.addEventListener('pagehide', () => {
    clearPollTimer();
  });

  transport.subscribe?.((announceChange) => {
    void refreshStatus(announceChange);
  });

  void refreshStatus(false).then(() => {
    transport.onInitialStatus?.(current, { enableButton });
  });
}
