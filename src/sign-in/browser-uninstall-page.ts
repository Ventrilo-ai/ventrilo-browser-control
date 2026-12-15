export async function reportUninstall(): Promise<void> {
  const status = document.getElementById('uninstall-status');
  if (status === null) return;
  try {
    // Delimiter '~' is paired with `extension/browser-installation.ts` because
    // signed routing tokens contain dots (`v1.<64-hex>.<sig>`).
    const [bridge, key, extra] = location.hash.slice(1).split('~');
    if (location.hash !== '') history.replaceState(null, '', location.pathname);
    if (!bridge || !key || extra !== undefined) {
      status.textContent =
        'You can check your browser list in Monitor settings.';
      return;
    }
    const response = await fetch(location.pathname, {
      method: 'POST',
      mode: 'same-origin',
      credentials: 'omit',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bridge, key }),
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status === 204 || response.status === 410) {
      status.textContent =
        response.status === 204
          ? 'This Chrome profile has been disconnected. Your past task history is still available in Ventrilo Monitor.'
          : 'This uninstall report is no longer current. You can check your browser list in Monitor settings.';
      return;
    }
    throw new Error(
      `Browser uninstall report returned ${String(response.status)}.`,
    );
  } catch {
    status.textContent =
      'Couldn’t confirm the uninstall report. Check your browser list in Monitor settings.';
  }
}

if (typeof document !== 'undefined') void reportUninstall();
