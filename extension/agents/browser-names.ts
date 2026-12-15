import type { MonitorBrowser } from '../../src/monitor/index.ts';

const platforms = {
  mac: 'Mac',
  win: 'Windows',
  linux: 'Linux',
  cros: 'ChromeOS',
};

export function browserDefaultName(browser: MonitorBrowser): string {
  if (browser.naming.defaultName !== undefined)
    return browser.naming.defaultName;
  const platform = browser.naming.platform;
  return platform === null ? 'Chrome' : `Chrome on ${platforms[platform]}`;
}

function baseName(browser: MonitorBrowser): string {
  return browser.naming.nickname ?? browserDefaultName(browser);
}

export function browserDisplayName(
  id: string,
  browsers: readonly MonitorBrowser[],
): string {
  const browser = browsers.find((entry) => entry.id === id);
  if (browser === undefined) return `Chrome · ${id.slice(0, 8)}`;
  const name = baseName(browser);
  if (
    browser.naming.nickname === null &&
    browser.naming.defaultName !== undefined
  )
    return name;
  const normalized = name.normalize().toLowerCase();
  const collisions = browsers.filter(
    (entry) =>
      entry.id !== id &&
      baseName(entry).normalize().toLowerCase() === normalized,
  );
  if (collisions.length === 0) return name;
  let length = 4;
  while (
    length < id.length &&
    collisions.some((entry) => entry.id.startsWith(id.slice(0, length)))
  ) {
    length++;
  }
  return `${name} · ${id.slice(0, length)}`;
}
