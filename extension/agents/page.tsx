// Both builds mount the same monitor; host.ts selects the host adapter.
import { createRoot } from 'react-dom/client';
import { focusLocalTab } from '../../src/sign-in/browser-identity.ts';
import { resetImages } from './images.ts';
import { Monitor } from './monitor.tsx';
import { createMonitorStore } from './state.ts';
import { monitorHost } from './host.ts';
import {
  readAccountDeletionUrl,
  readExtensionStoreUrl,
  readUsageAnalyticsDisabled,
  type MonitorSurface,
} from './surface.ts';
import { applyTheme, watchTheme } from './theme.ts';
import { useSyncExternalStore, type ReactElement } from 'react';

function triggerBlobDownload(blob: Blob, filename: string): void {
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = filename;
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => {
    URL.revokeObjectURL(objectUrl);
  }, 15_000);
}

const accountDeletionUrl = readAccountDeletionUrl();
const extensionStoreUrl = readExtensionStoreUrl();
const usageAnalyticsDisabled = readUsageAnalyticsDisabled();
const web: MonitorSurface = {
  kind: 'web',
  email: document.querySelector<HTMLMetaElement>(
    'meta[name="ventrilo-account-email"]',
  )?.content,
  signOutAction: '/signout',
  ...(accountDeletionUrl === undefined ? {} : { accountDeletionUrl }),
  ...(extensionStoreUrl === undefined ? {} : { extensionStoreUrl }),
  ...(usageAnalyticsDisabled ? { usageAnalyticsDisabled: true } : {}),
  focusTab: focusLocalTab,
  downloadFile: (blob, filename) => {
    triggerBlobDownload(blob, filename);
    return Promise.resolve('started');
  },
};
const subscribeWeb = (): (() => void) => () => undefined;
const getWeb = (): MonitorSurface => web;

function Page(): ReactElement {
  const surface = useSyncExternalStore(
    monitorHost?.subscribeSurface ?? subscribeWeb,
    monitorHost?.getSurface ?? getWeb,
  );
  return <Monitor store={store} surface={surface} />;
}

applyTheme();
watchTheme();
const container = document.getElementById('root');
if (container === null)
  throw new Error('The monitor page is missing its root element.');
const store = createMonitorStore();
createRoot(container, {
  onUncaughtError(cause) {
    console.error(new Error('The monitor stopped rendering.', { cause }));
    container.textContent =
      'The monitor hit an unexpected problem. Reload the page to continue.';
  },
}).render(<Page />);
window.addEventListener('pagehide', () => {
  store.dispose();
  resetImages();
});
// A page restored from the back/forward cache has a closed connection.
window.addEventListener('pageshow', (event) => {
  if (event.persisted) location.reload();
});
