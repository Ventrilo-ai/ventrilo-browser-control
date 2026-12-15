// Home's filter bar: the status and agent filters both views share, and the
// grid/list switch this device remembers. Also owns the single-select menu
// that list column headers reuse.
import {
  useId,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react';
import { CheckIcon, ChevronDownIcon, GridIcon, ListIcon } from './icons.tsx';
import { moveFocus } from './menu-keys.ts';
import {
  statusLabels,
  taskStatuses,
  type HomeFilters,
  type StatusFilter,
} from './team.ts';

export const noFilters: HomeFilters = { status: 'all', agent: null };

export type HomeView = 'grid' | 'list';

const viewKey = 'ventrilo.monitor.home-view';

/** Storage can be unavailable (ChatGPT's sandbox); Home then opens as a grid. */
export function readView(): HomeView {
  try {
    return localStorage.getItem(viewKey) === 'list' ? 'list' : 'grid';
  } catch (cause) {
    console.warn(
      new Error('The saved task view could not be read.', { cause }),
    );
    return 'grid';
  }
}
export function saveView(view: HomeView): void {
  try {
    localStorage.setItem(viewKey, view);
  } catch (cause) {
    console.warn(
      new Error('The task view could not be saved on this device.', { cause }),
    );
  }
}

export interface Choice<T> {
  readonly value: T;
  readonly label: string;
}

const allAgents = 'All agents';

/** "All agents" first, as the default, then each agent name. */
export function agentChoices(
  agents: readonly string[],
): readonly Choice<string | null>[] {
  return [
    { value: null, label: allAgents },
    ...agents.map((name) => ({ value: name, label: name })),
  ];
}

const choiceSelector = '[role="menuitemradio"]';

/**
 * A button opening a native popover menu with one checked choice. The first
 * choice is the default; any other marks the trigger `data-active`.
 */
export function ChoiceMenu<T>({
  label,
  choices,
  value,
  onChange,
  className,
  children,
}: {
  /** What is being chosen, as in "Agent". */
  readonly label: string;
  readonly choices: readonly Choice<T>[];
  readonly value: T;
  readonly onChange: (next: T) => void;
  readonly className?: string;
  /** The trigger's visible content, including its trailing icon. */
  readonly children: ReactNode;
}): ReactElement {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const current = choices.find((choice) => choice.value === value);
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className={`choice-trigger${className === undefined ? '' : ` ${className}`}`}
        data-active={value === choices[0]?.value ? undefined : ''}
        popoverTarget={id}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`${label}: ${current?.label ?? String(value)}`}
        onKeyDown={(event) => {
          if (open || !['ArrowDown', 'ArrowUp'].includes(event.key)) return;
          event.preventDefault();
          event.currentTarget.click();
        }}
      >
        {children}
      </button>
      {/* Directly after its trigger, which is also its implicit anchor. */}
      <div
        ref={popup}
        id={id}
        popover="auto"
        className="choice-popup"
        onToggle={(event) => {
          const expanded = event.newState === 'open';
          setOpen(expanded);
          if (expanded)
            (
              popup.current?.querySelector<HTMLElement>(
                '[aria-checked="true"]',
              ) ?? popup.current?.querySelector<HTMLElement>(choiceSelector)
            )?.focus();
        }}
      >
        <div
          role="menu"
          aria-label={label}
          onKeyDown={(event) => {
            // Tab leaves the menu and closes it.
            if (event.key === 'Tab') popup.current?.hidePopover();
            else moveFocus(event, choiceSelector);
          }}
        >
          {choices.map((choice) => (
            <button
              key={choice.label}
              type="button"
              role="menuitemradio"
              aria-checked={choice.value === value}
              className="choice-item"
              onClick={(event) => {
                onChange(choice.value);
                // A pointer choice returns focus without the keyboard ring.
                trigger.current?.focus({ focusVisible: event.detail === 0 });
                popup.current?.hidePopover();
              }}
            >
              <span className="choice-label">{choice.label}</span>
              {choice.value === value ? <CheckIcon /> : null}
            </button>
          ))}
        </div>
      </div>
    </>
  );
}

const statusChoices: readonly Choice<StatusFilter>[] = [
  { value: 'all', label: 'All' },
  ...taskStatuses.map((value) => ({ value, label: statusLabels[value] })),
];

/** Native radios styled as one pill; arrow keys move between them. */
function StatusSegments({
  value,
  onChange,
}: {
  readonly value: StatusFilter;
  readonly onChange: (next: StatusFilter) => void;
}): ReactElement {
  const name = useId();
  return (
    <div className="segmented" role="radiogroup" aria-label="Status">
      {statusChoices.map((choice) => (
        <label key={choice.value} className="segment">
          <input
            type="radio"
            name={name}
            value={choice.value}
            checked={choice.value === value}
            onChange={() => {
              onChange(choice.value);
            }}
          />
          {choice.label}
        </label>
      ))}
    </div>
  );
}

const views: readonly {
  readonly value: HomeView;
  readonly label: string;
  readonly icon: ReactElement;
}[] = [
  { value: 'grid', label: 'Grid view', icon: <GridIcon /> },
  { value: 'list', label: 'List view', icon: <ListIcon /> },
];

export function FilterBar({
  filters,
  onFilters,
  agents,
  view,
  onView,
}: {
  readonly filters: HomeFilters;
  readonly onFilters: (next: HomeFilters) => void;
  /** Distinct agent names on loaded tasks. */
  readonly agents: readonly string[];
  readonly view: HomeView;
  readonly onView: (next: HomeView) => void;
}): ReactElement {
  return (
    <div className="filter-bar">
      <div className="filters">
        <StatusSegments
          value={filters.status}
          onChange={(status) => {
            onFilters({ ...filters, status });
          }}
        />
        <ChoiceMenu
          label="Agent"
          choices={agentChoices(agents)}
          value={filters.agent}
          onChange={(agent) => {
            onFilters({ ...filters, agent });
          }}
        >
          <span className="choice-value">{filters.agent ?? allAgents}</span>
          <ChevronDownIcon />
        </ChoiceMenu>
      </div>
      <div className="view-toggle" role="group" aria-label="Layout">
        {views.map((option) => (
          <button
            key={option.value}
            type="button"
            className="icon"
            aria-label={option.label}
            aria-pressed={option.value === view}
            onClick={() => {
              onView(option.value);
            }}
          >
            {option.icon}
          </button>
        ))}
      </div>
    </div>
  );
}
