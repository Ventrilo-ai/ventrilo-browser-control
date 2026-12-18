// Branded extension-bundled fallback page for enabling/disabling Chrome's
// optional `nativeMessaging` permission with a real extension user gesture.

import {
  localCliStatusSchema,
  type LocalCliActionOutcome,
  type LocalCliStatus,
} from '../src/sign-in/local-cli-contracts.ts';
import { mountLocalCliControls } from '../src/sign-in/local-cli-ui.ts';
import { isNativeMessagingOptional } from './local-cli-control.ts';

async function queryStatus(): Promise<LocalCliStatus> {
  const granted = await chrome.permissions.contains({
    permissions: ['nativeMessaging'],
  });
  const fallback: LocalCliStatus = {
    installed: true,
    granted,
    optional: isNativeMessagingOptional(),
    connected: false,
    stopped: false,
    extensionVersion: chrome.runtime.getManifest().version,
  };
  try {
    const reply: unknown = await chrome.runtime.sendMessage({
      type: 'local-cli-internal-status',
    });
    const parsed = localCliStatusSchema.safeParse(reply);
    return parsed.success ? parsed.data : fallback;
  } catch {
    return fallback;
  }
}

async function syncServiceWorker(resume: boolean): Promise<LocalCliStatus> {
  try {
    const reply: unknown = await chrome.runtime.sendMessage({
      type: 'local-cli-internal-sync',
      resume,
    });
    const parsed = localCliStatusSchema.safeParse(reply);
    if (parsed.success) return parsed.data;
  } catch {
    // Fall back to reading Chrome permission state directly.
  }
  return queryStatus();
}

function enableWithUserGesture(): Promise<LocalCliActionOutcome> {
  // Call chrome.permissions.request synchronously inside the click handler
  // to preserve Chrome's user-gesture requirement.
  return chrome.permissions
    .request({ permissions: ['nativeMessaging'] })
    .then(async (granted): Promise<LocalCliActionOutcome> => {
      const next = await syncServiceWorker(granted);
      return granted
        ? { status: 'enabled', connected: next.connected }
        : { status: 'denied' };
    });
}

async function resumeLocalCli(): Promise<LocalCliActionOutcome> {
  const next = await syncServiceWorker(true);
  return { status: 'enabled', connected: next.connected };
}

async function disableLocalCli(): Promise<LocalCliActionOutcome> {
  if (!isNativeMessagingOptional()) return { status: 'required' };
  const removed = await chrome.permissions.remove({
    permissions: ['nativeMessaging'],
  });
  await syncServiceWorker(false);
  return removed
    ? { status: 'disabled' }
    : { status: 'failed', error: 'Local CLI permission could not be removed.' };
}

if (
  window.top !== window ||
  location.protocol !== 'chrome-extension:' ||
  location.hostname !== chrome.runtime.id ||
  location.pathname !== '/local-cli.html'
) {
  throw new Error('Local CLI settings require the original extension page.');
}

mountLocalCliControls({
  loadStatus: queryStatus,
  onEnable: enableWithUserGesture,
  onResume: resumeLocalCli,
  onDisable: disableLocalCli,
  copy: {
    disabledSummary:
      'Local CLI access is off. Click Enable Local CLI below to approve Chrome’s Native Messaging permission for this profile.',
    stoppedSummary:
      'Local CLI control was stopped from the in-tab Stop button. Click Resume Local CLI when you are ready to allow commands again.',
    connectedSummary:
      'Local CLI is enabled and connected to your local Ventrilo Native Messaging host. You can close this tab and run CLI commands in your terminal.',
    waitingSummary:
      'Chrome permission is granted. If you have not installed the local host yet, run the init command below in your terminal.',
    enabledWithoutHostAnnouncement:
      'Chrome permission granted. Connecting to the local host — run the init command below if you have not installed it yet.',
    missingResponseError: 'Could not update Local CLI access. Try again.',
  },
  subscribe: (refresh) => {
    chrome.permissions.onAdded.addListener(() => {
      refresh(false);
    });
    chrome.permissions.onRemoved.addListener(() => {
      refresh(false);
    });
  },
  onInitialStatus: (status, { enableButton }) => {
    if (location.hash === '#enable' && status !== null && !status.granted) {
      enableButton.focus();
    }
  },
});
