// Keyboard movement shared by the popover menus.
import type { KeyboardEvent } from 'react';

/** Arrow keys, Home and End move focus among the items `selector` matches. */
export function moveFocus(
  event: KeyboardEvent<HTMLElement>,
  selector: string,
): void {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
  const items = [
    ...event.currentTarget.querySelectorAll<HTMLElement>(selector),
  ];
  if (items.length === 0) return;
  event.preventDefault();
  const at = items.findIndex((item) => item === document.activeElement);
  let next = 0;
  if (event.key === 'End') next = items.length - 1;
  if (event.key === 'ArrowDown') next = (at + 1) % items.length;
  if (event.key === 'ArrowUp') next = at <= 0 ? items.length - 1 : at - 1;
  items[next]?.focus();
}
