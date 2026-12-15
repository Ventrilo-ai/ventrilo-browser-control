// The monitor's appearance on this device. System follows the embedding host's
// theme when one is known, otherwise the operating system preference.
export type ThemePreference = 'system' | 'light' | 'dark';
type HostTheme = 'light' | 'dark';

const storageKey = 'ventrilo-theme';
const listeners = new Set<() => void>();
let preference: ThemePreference | undefined;
let host: HostTheme | undefined;

export function parseTheme(value: unknown): ThemePreference {
  return value === 'light' || value === 'dark' ? value : 'system';
}

function stored(): ThemePreference {
  try {
    return parseTheme(localStorage.getItem(storageKey));
  } catch (cause) {
    console.warn(new Error('The saved appearance is unavailable.', { cause }));
    return 'system';
  }
}

function apply(): void {
  const theme = readTheme();
  document.documentElement.style.colorScheme =
    theme === 'system' ? (host ?? '') : theme;
}

export function readTheme(): ThemePreference {
  preference ??= stored();
  return preference;
}

/** Applies the choice now and keeps it for this page even if saving fails. */
export function saveTheme(next: ThemePreference): void {
  preference = next;
  try {
    if (next === 'system') localStorage.removeItem(storageKey);
    else localStorage.setItem(storageKey, next);
  } catch (cause) {
    console.warn(new Error('The appearance could not be saved.', { cause }));
  }
  apply();
  for (const listener of listeners) listener();
}

function onStorage(event: StorageEvent): void {
  if (event.key !== null && event.key !== storageKey) return;
  preference = stored();
  apply();
  for (const listener of listeners) listener();
}

/** Records the embedding host's theme, which System follows, and applies. */
export function applyTheme(hostTheme?: HostTheme): void {
  host = hostTheme;
  apply();
}

/**
 * Follows choices made in this device's other monitor tabs for as long as the
 * page lives, whichever view is open. The page starts it once.
 */
export function watchTheme(): void {
  window.addEventListener('storage', onStorage);
}

/** Tells a view when the choice changes, here or in another tab. */
export function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
