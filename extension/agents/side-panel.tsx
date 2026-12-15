// What the task view's side panels share: the header that names a panel and
// opens or closes it, a step's screenshot at thumbnail size, and the observer
// that says which rows are near view, so only those hold a screenshot.
import { useState, type ReactElement } from 'react';
import type { HistoryEntry } from '../../src/monitor/index.ts';
import { ChevronDownIcon, ImageIcon } from './icons.tsx';
import { markImageFailed, useImage } from './images.ts';

/**
 * The panel's heading with its count. With `onToggle` the title is a button
 * that covers the whole header and opens or closes the panel.
 */
export function PanelHead({
  icon,
  title,
  titleId,
  meta,
  open,
  onToggle,
}: {
  readonly icon: ReactElement;
  readonly title: string;
  readonly titleId: string;
  readonly meta: string;
  readonly open: boolean;
  /** Absent for a panel that always stays open. */
  readonly onToggle?: (() => void) | undefined;
}): ReactElement {
  return (
    <header className="panel-head">
      <span className="panel-icon" aria-hidden="true">
        {icon}
      </span>
      <h2 id={titleId}>
        {onToggle === undefined ? (
          title
        ) : (
          <button
            type="button"
            className="panel-toggle"
            aria-expanded={open}
            onClick={onToggle}
          >
            {title}
          </button>
        )}
      </h2>
      <p className="panel-meta">{meta}</p>
      {onToggle === undefined ? null : (
        <span className="panel-chevron" aria-hidden="true">
          <ChevronDownIcon />
        </span>
      )}
    </header>
  );
}

/** Calls back while a row is near its panel's visible area. */
export type Watch = (
  element: Element,
  onChange: (near: boolean) => void,
) => () => void;

/** One shared observer for every row, rooted at the panel's scroll area. */
export function useNearby(root: () => Element | null): Watch {
  const [watch] = useState((): Watch => {
    const callbacks = new Map<Element, (near: boolean) => void>();
    let observer: IntersectionObserver | null = null;
    return (element, onChange) => {
      // Created by the first row, once the scroll area has been attached.
      observer ??= new IntersectionObserver(
        (entries) => {
          for (const entry of entries)
            callbacks.get(entry.target)?.(entry.isIntersecting);
        },
        { root: root(), rootMargin: '240px 0px' },
      );
      callbacks.set(element, onChange);
      observer.observe(element);
      return () => {
        callbacks.delete(element);
        observer?.unobserve(element);
      };
    };
  });
  return watch;
}

/** One step's screenshot, filling the thumbnail frame around it. */
export function StepThumbnail({
  entry,
}: {
  readonly entry: HistoryEntry;
}): ReactElement | null {
  const image = useImage(entry.id, 'normal', entry.browser);
  if (image?.state === 'ready')
    return (
      <img
        className="step-thumb-image"
        src={image.url}
        alt=""
        decoding="async"
        onError={() => {
          markImageFailed(image.id, image.url);
        }}
      />
    );
  if (image?.state === 'unavailable' || image?.state === 'failed')
    return <ImageIcon unavailable />;
  return null;
}
