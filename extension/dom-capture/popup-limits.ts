// The page decides how many window.open calls one automated click relays, so
// Capture bounds the background tabs it opens for them.
const popupsPerClick = 4;
// Shared by every click of one batch or sequence. Those accept at most eight
// clicks, so each may still open one tab.
const popupsPerOperation = 8;

/** Why one click's relayed popups are refused whole, or null when they fit. */
export function popupLimitRefusal(
  requested: number,
  opened: number,
): string | null {
  if (requested > popupsPerClick)
    return `The click was dispatched, but its popup requests (${String(requested)}) exceed the ${String(popupsPerClick)} background tabs one click may open. No tab was opened for this click.`;
  if (opened + requested > popupsPerOperation)
    return `The click was dispatched, but its popup requests (${String(requested)}) exceed what remains of the ${String(popupsPerOperation)} background tabs one operation may open (${String(opened)} already opened). No tab was opened for this click.`;
  return null;
}
