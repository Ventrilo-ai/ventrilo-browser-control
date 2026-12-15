// Timelapse Studio quiet control bar (native top-layer popovers with anchor
// positioning and keyboard menu navigation), split MP4/GIF download button,
// and collapsible vertical step-trim list.
import {
  useEffect,
  useId,
  useRef,
  useState,
  type ReactElement,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { DownloadIcon, EyeIcon, EyeOffIcon } from '../icons.tsx';
import { moveFocus } from '../menu-keys.ts';
import {
  ratioList,
  ratioSpecs,
  stepMidpointSec,
  type ExportFrameBudget,
  type TimelapseDuration,
  type TimelapseExportFormat,
  type TimelapseSettings,
  type TimelapseTimeline,
} from './model.ts';

const durations: readonly TimelapseDuration[] = [6, 12, 20];
const menuItemSelector = '.tl-popover-item:not(:disabled)';

function PlatformIcons({
  ratio,
}: {
  readonly ratio: TimelapseSettings['ratio'];
}): ReactElement {
  if (ratio === '16:9') {
    return (
      <span className="tl-platform-icons" aria-hidden="true">
        <svg
          className="tl-platform-icon"
          viewBox="0 0 24 24"
          fill="currentColor"
        >
          <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
        </svg>
        <svg
          className="tl-platform-icon"
          viewBox="0 0 24 24"
          fill="currentColor"
        >
          <path d="M23.5 6.2a3 3 0 0 0-2.1-2.1C19.5 3.5 12 3.5 12 3.5s-7.5 0-9.4.6A3 3 0 0 0 .5 6.2 31.4 31.4 0 0 0 0 12a31.4 31.4 0 0 0 .5 5.8 3 3 0 0 0 2.1 2.1c1.9.6 9.4.6 9.4.6s7.5 0 9.4-.6a3 3 0 0 0 2.1-2.1A31.4 31.4 0 0 0 24 12a31.4 31.4 0 0 0-.5-5.8zM9.6 15.6V8.4L15.9 12z" />
        </svg>
      </span>
    );
  }
  if (ratio === '9:16') {
    return (
      <span className="tl-platform-icons" aria-hidden="true">
        <svg
          className="tl-platform-icon"
          viewBox="0 0 24 24"
          fill="currentColor"
        >
          <path d="M19.59 6.69a4.83 4.83 0 0 1-3.77-4.25V2h-3.45v13.67a2.89 2.89 0 0 1-2.88 2.5 2.89 2.89 0 0 1-2.89-2.89 2.89 2.89 0 0 1 2.89-2.89c.3 0 .59.05.86.13V8.96a6.34 6.34 0 0 0-.86-.06A6.34 6.34 0 0 0 3.15 15.2a6.34 6.34 0 0 0 6.34 6.34 6.34 6.34 0 0 0 6.34-6.34V8.87a8.16 8.16 0 0 0 4.77 1.52V6.94a4.85 4.85 0 0 1-1.01-.25z" />
        </svg>
        <svg
          className="tl-platform-icon"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <rect x="3" y="3" width="18" height="18" rx="4.5" />
          <path d="M3 8.5h18M9 3l2.5 5.5M14.5 3 17 8.5" />
          <path d="M10.5 12v5l4.5-2.5z" fill="currentColor" stroke="none" />
        </svg>
      </span>
    );
  }
  return (
    <span className="tl-platform-icons" aria-hidden="true">
      <svg className="tl-platform-icon" viewBox="0 0 24 24" fill="currentColor">
        <path d="M19 3a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zm-.5 15.5v-5.3a3.26 3.26 0 0 0-3.26-3.26c-.85 0-1.84.52-2.28 1.3v-1.11h-2.79v8.37h2.79v-4.93c0-.77.62-1.4 1.39-1.4a1.4 1.4 0 0 1 1.4 1.4v4.93zM6.88 8.56a1.68 1.68 0 0 0 1.68-1.68c0-.93-.75-1.69-1.68-1.69a1.69 1.69 0 0 0-1.69 1.69c0 .93.76 1.68 1.69 1.68m1.39 9.94v-8.37H5.5v8.37z" />
      </svg>
      <svg
        className="tl-platform-icon"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <rect x="3" y="3" width="18" height="18" rx="5" />
        <circle cx="12" cy="12" r="4" />
        <circle cx="17.5" cy="6.5" r="1" fill="currentColor" stroke="none" />
      </svg>
    </span>
  );
}

function ChevronIcon(): ReactElement {
  return (
    <svg
      className="tl-chevron"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

function closePopoverIfOpen(el: HTMLDivElement | null): void {
  if (el?.matches(':popover-open') === true) {
    el.hidePopover();
  }
}

export function QuietControlBar({
  settings,
  includedCount,
  totalCount,
  stepsOpen,
  stepsDrawerId,
  visible,
  onToggleSteps,
  onUpdate,
  action,
}: {
  readonly settings: TimelapseSettings;
  readonly includedCount: number;
  readonly totalCount: number;
  readonly stepsOpen: boolean;
  readonly stepsDrawerId: string;
  readonly visible: boolean;
  readonly onToggleSteps: () => void;
  readonly onUpdate: (patch: Partial<TimelapseSettings>) => void;
  readonly action: ReactElement;
}): ReactElement {
  const formatId = useId();
  const optionsId = useId();
  const formatAnchor = `--tl-format-${CSS.escape(formatId)}`;
  const optionsAnchor = `--tl-options-${CSS.escape(optionsId)}`;
  const formatPopup = useRef<HTMLDivElement>(null);
  const optionsPopup = useRef<HTMLDivElement>(null);
  const [formatOpen, setFormatOpen] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);

  useEffect(() => {
    if (visible) return;
    closePopoverIfOpen(formatPopup.current);
    closePopoverIfOpen(optionsPopup.current);
  }, [visible]);

  const activeSpec = ratioSpecs[settings.ratio];
  const themeLabel = settings.theme === 'light' ? 'Light' : 'Dark';
  const cardsSuffix = settings.titleCards ? ' · Title cards' : '';
  const optionsSummary = `${String(settings.durationSeconds)}s · ${themeLabel}${cardsSuffix}`;
  const trimLabel =
    includedCount < totalCount
      ? `Trim steps (${String(includedCount)} of ${String(totalCount)})`
      : `Trim steps (${String(totalCount)})`;

  return (
    <div className="tl-quiet-bar">
      <div className="tl-quiet-chips">
        <button
          type="button"
          className="tl-chip-trigger"
          style={{ anchorName: formatAnchor }}
          popoverTarget={formatId}
          aria-haspopup="menu"
          aria-expanded={formatOpen}
          data-open={formatOpen ? '' : undefined}
        >
          <PlatformIcons ratio={settings.ratio} />
          <span className="tl-chip-label">{activeSpec.platforms}</span>
          <ChevronIcon />
        </button>

        {createPortal(
          <div
            ref={formatPopup}
            id={formatId}
            popover="auto"
            className="tl-popover tl-popover-format"
            role="menu"
            aria-label="Choose format"
            style={{ positionAnchor: formatAnchor }}
            onToggle={(event) => {
              const expanded = event.newState === 'open';
              setFormatOpen(expanded);
              if (expanded) {
                const selected =
                  formatPopup.current?.querySelector<HTMLElement>(
                    `${menuItemSelector}[data-selected]`,
                  );
                const first =
                  formatPopup.current?.querySelector<HTMLElement>(
                    menuItemSelector,
                  );
                (selected ?? first)?.focus();
              }
            }}
            onKeyDown={(event) => {
              moveFocus(event, menuItemSelector);
            }}
          >
            {ratioList.map((spec) => (
              <button
                key={spec.id}
                type="button"
                role="menuitemradio"
                aria-checked={settings.ratio === spec.id}
                className="tl-popover-item"
                data-selected={settings.ratio === spec.id ? '' : undefined}
                onClick={() => {
                  onUpdate({ ratio: spec.id });
                  formatPopup.current?.hidePopover();
                }}
              >
                <span className="tl-popover-item-start">
                  <PlatformIcons ratio={spec.id} />
                  <span>{spec.platforms}</span>
                </span>
                <span className="tl-popover-ratio tl-mono">{spec.label}</span>
              </button>
            ))}
          </div>,
          document.body,
        )}

        <span className="tl-quiet-sep" aria-hidden="true">
          ·
        </span>

        <button
          type="button"
          className="tl-chip-trigger"
          style={{ anchorName: optionsAnchor }}
          popoverTarget={optionsId}
          aria-haspopup="dialog"
          aria-expanded={optionsOpen}
          data-open={optionsOpen ? '' : undefined}
        >
          <span className="tl-chip-label">{optionsSummary}</span>
          <ChevronIcon />
        </button>

        {createPortal(
          <div
            ref={optionsPopup}
            id={optionsId}
            popover="auto"
            className="tl-popover tl-popover-options"
            role="dialog"
            aria-label="Timelapse options"
            style={{ positionAnchor: optionsAnchor }}
            onToggle={(event) => {
              setOptionsOpen(event.newState === 'open');
            }}
          >
            <div className="tl-popover-row">
              <span className="tl-popover-row-label">Length</span>
              <div className="tl-segmented" role="group" aria-label="Length">
                {durations.map((sec) => (
                  <button
                    key={String(sec)}
                    type="button"
                    aria-pressed={settings.durationSeconds === sec}
                    data-selected={
                      settings.durationSeconds === sec ? '' : undefined
                    }
                    onClick={() => {
                      onUpdate({ durationSeconds: sec });
                    }}
                  >
                    {String(sec)}s
                  </button>
                ))}
              </div>
            </div>

            <div className="tl-popover-row">
              <span className="tl-popover-row-label">Theme</span>
              <div className="tl-segmented" role="group" aria-label="Theme">
                {(['dark', 'light'] as const).map((theme) => (
                  <button
                    key={theme}
                    type="button"
                    aria-pressed={settings.theme === theme}
                    data-selected={settings.theme === theme ? '' : undefined}
                    onClick={() => {
                      onUpdate({ theme });
                    }}
                  >
                    {theme === 'dark' ? 'Dark' : 'Light'}
                  </button>
                ))}
              </div>
            </div>

            <label className="tl-popover-check">
              <span>Intro &amp; outro cards</span>
              <input
                type="checkbox"
                checked={settings.titleCards}
                onChange={(event) => {
                  onUpdate({ titleCards: event.currentTarget.checked });
                }}
              />
            </label>
          </div>,
          document.body,
        )}

        <span className="tl-quiet-sep" aria-hidden="true">
          ·
        </span>

        <button
          type="button"
          className="tl-chip-trigger tl-trim-trigger"
          disabled={totalCount === 0}
          aria-expanded={stepsOpen}
          aria-controls={stepsOpen ? stepsDrawerId : undefined}
          data-open={stepsOpen ? '' : undefined}
          onClick={onToggleSteps}
        >
          <span className="tl-chip-label">{trimLabel}</span>
          <ChevronIcon />
        </button>
      </div>

      <div className="tl-quiet-action">{action}</div>
    </div>
  );
}

function formatBudgetSubtext(
  base: string,
  budget: ExportFrameBudget,
  durationSeconds: TimelapseDuration,
  formatLabel: string,
): { readonly text: string; readonly warning: boolean } {
  if (budget.omittedStepCount === 0) return { text: base, warning: false };
  const noun = budget.omittedStepCount === 1 ? 'step' : 'steps';
  return {
    text: `${String(durationSeconds)}s ${formatLabel} holds ${String(budget.bodyFrames)} frames — ${String(budget.omittedStepCount)} ${noun} omitted`,
    warning: true,
  };
}

export function DownloadSplitButton({
  disabled,
  visible,
  mainButtonRef,
  durationSeconds,
  mp4Budget,
  gifBudget,
  onDownload,
}: {
  readonly disabled: boolean;
  readonly visible: boolean;
  readonly mainButtonRef?: RefObject<HTMLButtonElement | null>;
  readonly durationSeconds: TimelapseDuration;
  readonly mp4Budget: ExportFrameBudget;
  readonly gifBudget: ExportFrameBudget;
  readonly onDownload: (format: TimelapseExportFormat) => void;
}): ReactElement {
  const menuId = useId();
  const menuAnchor = `--tl-download-${CSS.escape(menuId)}`;
  const menuPopup = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (visible) return;
    closePopoverIfOpen(menuPopup.current);
  }, [visible]);

  const downloadItems = [
    {
      format: 'mp4' as const,
      title: 'Download MP4',
      meta: formatBudgetSubtext(
        '1080p · 30 fps',
        mp4Budget,
        durationSeconds,
        'MP4',
      ),
    },
    {
      format: 'gif' as const,
      title: 'Download GIF',
      meta: formatBudgetSubtext(
        'Looping · 12 fps',
        gifBudget,
        durationSeconds,
        'GIF',
      ),
    },
  ] as const;

  return (
    <div className="tl-split-cta">
      <button
        ref={mainButtonRef}
        type="button"
        className="primary tl-split-main"
        disabled={disabled}
        onClick={() => {
          onDownload('mp4');
        }}
      >
        <DownloadIcon />
        <span>Download MP4</span>
      </button>
      <button
        type="button"
        className="primary tl-split-caret"
        disabled={disabled}
        style={{ anchorName: menuAnchor }}
        popoverTarget={menuId}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="More download formats"
      >
        <ChevronIcon />
      </button>

      {createPortal(
        <div
          ref={menuPopup}
          id={menuId}
          popover="auto"
          className="tl-popover tl-popover-download"
          role="menu"
          aria-label="Download format"
          style={{ positionAnchor: menuAnchor }}
          onToggle={(event) => {
            const expanded = event.newState === 'open';
            setOpen(expanded);
            if (expanded) {
              menuPopup.current
                ?.querySelector<HTMLElement>(menuItemSelector)
                ?.focus();
            }
          }}
          onKeyDown={(event) => {
            moveFocus(event, menuItemSelector);
          }}
        >
          {downloadItems.map((item) => (
            <button
              key={item.format}
              type="button"
              role="menuitem"
              className="tl-popover-item tl-download-item"
              onClick={() => {
                menuPopup.current?.hidePopover();
                onDownload(item.format);
              }}
            >
              <span className="tl-download-item-title">{item.title}</span>
              <span
                className="tl-download-item-sub"
                data-warning={item.meta.warning ? '' : undefined}
              >
                {item.meta.text}
              </span>
            </button>
          ))}
        </div>,
        document.body,
      )}
    </div>
  );
}

export function StepStrip({
  id,
  timeline,
  settings,
  activeKey,
  thumbnails,
  hasMulti,
  onSeekSec,
  onToggleSkip,
  onRestoreAll,
}: {
  readonly id: string;
  readonly timeline: TimelapseTimeline;
  readonly settings: TimelapseSettings;
  readonly activeKey: string | null;
  readonly thumbnails: ReadonlyMap<string, string>;
  readonly hasMulti: boolean;
  readonly onSeekSec: (sec: number) => void;
  readonly onToggleSkip: (entryId: string) => void;
  readonly onRestoreAll: () => void;
}): ReactElement {
  const skipped = new Set(settings.skippedIds);
  const includedCount = timeline.includedSteps.length;

  return (
    <section id={id} className="tl-strip" aria-label="Included steps">
      <div className="tl-strip-head">
        <div className="tl-strip-meta">
          <span className="tl-strip-count">
            {String(includedCount)} of {String(timeline.allSteps.length)} steps
            included
          </span>
          <span className="tl-strip-hint">
            · click a step to inspect &amp; pause
          </span>
        </div>
        {settings.skippedIds.length > 0 ? (
          <button
            type="button"
            className="ghost tl-restore-btn"
            onClick={onRestoreAll}
          >
            Restore all
          </button>
        ) : null}
      </div>

      <div className="tl-step-list">
        {timeline.allSteps.map((step, index) => {
          const isSkipped = skipped.has(step.entry.id);
          const isLastIncluded = !isSkipped && includedCount <= 1;
          const thumb = thumbnails.get(step.entry.id);
          const stepNumber = String(index + 1).padStart(2, '0');
          return (
            <div
              key={step.entry.id}
              className="tl-step-row"
              data-active={
                !isSkipped && activeKey === step.entry.id ? '' : undefined
              }
              data-skipped={isSkipped ? '' : undefined}
            >
              <button
                type="button"
                className="tl-step-jump"
                onClick={() => {
                  if (isSkipped) {
                    onToggleSkip(step.entry.id);
                    return;
                  }
                  const target = stepMidpointSec(timeline, step.entry.id);
                  if (target !== null) onSeekSec(target);
                }}
              >
                <span className="tl-step-num tl-mono">{stepNumber}</span>
                {thumb !== undefined ? (
                  <img src={thumb} alt="" className="tl-step-thumb" />
                ) : null}
                <span className="tl-step-title" title={step.title}>
                  {step.title}
                </span>
                {hasMulti ? (
                  <span className="tl-step-agent">
                    <span
                      className="tl-dot"
                      style={{ background: step.agentAccent }}
                    />
                    <span>{step.agentName}</span>
                  </span>
                ) : null}
              </button>
              <button
                type="button"
                className="icon tl-step-eye"
                disabled={isLastIncluded}
                title={isSkipped ? 'Include step' : 'Hide step from timelapse'}
                aria-label={
                  isSkipped ? `Include ${step.title}` : `Hide ${step.title}`
                }
                onClick={() => {
                  onToggleSkip(step.entry.id);
                }}
              >
                {isSkipped ? <EyeOffIcon /> : <EyeIcon />}
              </button>
            </div>
          );
        })}
      </div>
    </section>
  );
}
