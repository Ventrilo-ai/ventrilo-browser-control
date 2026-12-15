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
  mountLocalCliControls({
    loadStatus: loadHostedStatus,
    onEnable: () => runHostedAction('local-cli-enable'),
    onResume: () => runHostedAction('local-cli-resume'),
    onDisable: () => runHostedAction('local-cli-disable'),
    copy: {
      disabledSummary:
        'Local CLI access is off. Enable it to let terminal commands in this OS account control this Chrome profile without signing in to Ventrilo Cloud.',
      stoppedSummary:
        'Local CLI control was stopped from the in-tab Stop button. Resume when you are ready for terminal commands to run again.',
      connectedSummary:
        'Local CLI is enabled and connected to your local Ventrilo Native Messaging host. Terminal commands can control non-excluded tabs in this Chrome profile.',
      waitingSummary:
        'Chrome permission is enabled, and Ventrilo is ready for your local Native Messaging host. Run the init command below in your terminal if you have not installed it yet.',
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
