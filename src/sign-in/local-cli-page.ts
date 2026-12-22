// Client script for the no-login hosted `/local-cli` enablement page.
// Reuses `sendBrowserMessage()` and `mountLocalCliControls()`.

import { sendBrowserMessage } from './browser-identity.ts';
import {
  localCliStatusSchema,
  parseLocalCliActionOutcome,
  type LocalCliActionOutcome,
  type LocalCliStatus,
} from './local-cli-contracts.ts';
import { mountLocalCliControls } from './local-cli-ui.ts';

export const hostedAutoEnableStorageKey = 'ventrilo-local-cli-auto-opened';

export interface HostedAutoEnableController {
  readonly suppress: () => void;
  readonly maybeEnable: (
    status: LocalCliStatus | null,
    triggerEnable: () => void,
  ) => boolean;
}

/**
 * Coordinates the 1-click hosted `/local-cli` auto-handoff to the extension's
 * confirmation tab (`local-cli.html#enable`) at most once per tab session when
 * the extension is installed with optional `nativeMessaging` not yet granted.
 * Suppresses automatic re-opening once triggered, once `granted: true` is
 * observed, or after an explicit Enable/Disable click so users never loop.
 */
export function createHostedAutoEnable(
  options: {
    readonly storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
    readonly isVisible?: () => boolean;
  } = {},
): HostedAutoEnableController {
  let suppressed = false;

  const getStorage = (): Pick<Storage, 'getItem' | 'setItem'> | null => {
    if (options.storage !== undefined) return options.storage;
    try {
      return window.sessionStorage;
    } catch {
      return null;
    }
  };

  const isStoredSuppressed = (): boolean => {
    try {
      return getStorage()?.getItem(hostedAutoEnableStorageKey) === '1';
    } catch {
      return false;
    }
  };

  const suppress = (): void => {
    suppressed = true;
    try {
      getStorage()?.setItem(hostedAutoEnableStorageKey, '1');
    } catch {
      // Restricted storage contexts still honor in-memory suppression.
    }
  };

  const isVisible =
    options.isVisible ??
    (() =>
      typeof document === 'undefined' || document.visibilityState !== 'hidden');

  return {
    suppress,
    maybeEnable(status, triggerEnable) {
      if (status === null) return false;
      if (status.granted) {
        suppress();
        return false;
      }
      if (!status.optional) return false;
      if (suppressed || isStoredSuppressed()) return false;
      if (!isVisible()) return false;
      suppress();
      triggerEnable();
      return true;
    },
  };
}

async function loadHostedStatus(): Promise<LocalCliStatus | null> {
  const raw = await sendBrowserMessage({ type: 'local-cli-status' }, 2_500);
  const parsed = localCliStatusSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

async function runHostedAction(
  type: 'local-cli-enable' | 'local-cli-disable' | 'local-cli-resume',
): Promise<LocalCliActionOutcome | null> {
  const raw = await sendBrowserMessage({ type }, 15_000);
  return parseLocalCliActionOutcome(raw);
}

if (typeof document !== 'undefined') {
  const autoEnable = createHostedAutoEnable();
  mountLocalCliControls({
    loadStatus: loadHostedStatus,
    onEnable: () => {
      autoEnable.suppress();
      return runHostedAction('local-cli-enable');
    },
    onResume: () => runHostedAction('local-cli-resume'),
    onDisable: () => {
      autoEnable.suppress();
      return runHostedAction('local-cli-disable');
    },
    onStatus: (status, { triggerEnable }) => {
      autoEnable.maybeEnable(status, triggerEnable);
    },
    copy: {
      disabledSummary:
        'Off. Enable to let terminal commands control this Chrome profile locally.',
      stoppedSummary:
        'Stopped from Chrome. Resume when you are ready for terminal commands to run again.',
      connectedSummary:
        'Connected to your local host. Terminal commands can control non-excluded tabs in this profile.',
      waitingSummary:
        'Permission granted. Run the setup command below in your terminal if you have not yet.',
      enabledWithoutHostAnnouncement:
        'Local CLI enabled. Run the init command below if your local host is not installed yet.',
      missingResponseError:
        'The Ventrilo Chrome extension did not respond. Reload the extension and try again.',
    },
    subscribe: (refresh) => {
      const checkAgainButton = document.getElementById('local-cli-check-again');
      if (checkAgainButton instanceof HTMLButtonElement) {
        checkAgainButton.addEventListener('click', () => {
          refresh(true);
        });
      }
    },
  });
}
