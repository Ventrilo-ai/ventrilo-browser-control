// Native top-layer popover owns card and detail actions, dismissal and errors.
// It switches in place between the action list, the chat link form and the
// deletion confirmation.
import { useId, useRef, useState, type ReactElement } from 'react';
import { createPortal } from 'react-dom';
import type { MonitorChat } from '../../src/monitor/index.ts';
import { ChatLinkForm, recordChatActivation } from './chat-link.tsx';
import { recordChatLinkAction } from './client.ts';
import {
  ArchiveIcon,
  CheckIcon,
  LinkIcon,
  MoreIcon,
  OpenIcon,
  PinIcon,
  TrashIcon,
  UnpinIcon,
} from './icons.tsx';
import { moveFocus } from './menu-keys.ts';
import type { MonitorStore } from './state.ts';

type View = 'menu' | 'link' | 'delete';

const itemSelector = '.menu-item:not(:disabled)';

/** What didn't happen when pinning or unpinning failed, in every placement. */
export function pinFailure(pinned: boolean): string {
  return pinned
    ? 'This task couldn’t be unpinned. Try again.'
    : 'This task couldn’t be pinned. Try again.';
}

export function TaskActions({
  chat,
  online,
  store,
  placement = 'card',
}: {
  readonly chat: MonitorChat;
  readonly online: boolean;
  readonly store: MonitorStore;
  /** The task page shows Open in Chat, Pin, and Share timelapse as its own buttons. */
  readonly placement?: 'card' | 'task';
}): ReactElement {
  const own = placement === 'card';
  const id = useId();
  const anchor = `--task-actions-${CSS.escape(id)}`;
  const popup = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<View>('menu');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function show(next: View, focus?: string): void {
    setView(next);
    setError(null);
    if (focus !== undefined)
      requestAnimationFrame(() => {
        popup.current?.querySelector<HTMLElement>(focus)?.focus();
      });
  }

  // Request details go to the console; the popover says what didn't happen.
  async function change(
    action: () => Promise<void>,
    failure: string,
  ): Promise<void> {
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      await action();
      popup.current?.hidePopover();
      // Pin/archive move the card to another section and delete removes it.
      // Follow the task's remounted trigger, else keep focus in the feed.
      requestAnimationFrame(() => {
        const moved = document.querySelector<HTMLElement>(
          `.task-actions-trigger[data-chat="${chat.id}"]`,
        );
        (moved ?? document.getElementById('team-title'))?.focus();
      });
    } catch (cause) {
      console.error(new Error(failure, { cause }));
      setError(failure);
    } finally {
      setPending(false);
    }
  }

  const disabled = !online || pending;
  return (
    <div className="task-actions">
      <button
        type="button"
        className="task-actions-trigger"
        data-chat={chat.id}
        style={{ anchorName: anchor }}
        popoverTarget={id}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`Actions for ${chat.task}`}
      >
        <MoreIcon />
      </button>
      {createPortal(
        <div
          ref={popup}
          id={id}
          popover="auto"
          role={view === 'delete' ? 'alertdialog' : 'dialog'}
          aria-label={
            view === 'delete' ? undefined : `Actions for ${chat.task}`
          }
          aria-labelledby={view === 'delete' ? `${id}-delete-title` : undefined}
          aria-describedby={
            view === 'delete'
              ? `${id}-delete-body ${id}-delete-kept ${id}-delete-final`
              : undefined
          }
          className="task-actions-popup"
          data-view={view}
          style={{ positionAnchor: anchor }}
          onToggle={(event) => {
            const expanded = event.newState === 'open';
            setOpen(expanded);
            if (!expanded) {
              setView('menu');
              setError(null);
            } else
              popup.current?.querySelector<HTMLElement>(itemSelector)?.focus();
          }}
        >
          {view === 'menu' ? (
            <div
              className="menu"
              onKeyDown={(event) => {
                moveFocus(event, itemSelector);
              }}
            >
              {!own || chat.chat_url === null ? null : (
                <a
                  className="menu-item"
                  href={chat.chat_url}
                  target="_blank"
                  rel="noopener noreferrer"
                  onAuxClick={recordChatActivation}
                  onClick={(event) => {
                    recordChatActivation(event);
                    popup.current?.hidePopover();
                  }}
                >
                  <OpenIcon />
                  <span className="menu-label">Open chat</span>
                </a>
              )}
              {own ? (
                <button
                  type="button"
                  className="menu-item"
                  disabled={disabled}
                  onClick={() => {
                    void change(
                      () => store.pin(chat.id, !chat.pinned),
                      pinFailure(chat.pinned),
                    );
                  }}
                >
                  {chat.pinned ? <UnpinIcon /> : <PinIcon />}
                  <span className="menu-label">
                    {chat.pinned ? 'Unpin' : 'Pin'}
                  </span>
                </button>
              ) : null}
              <button
                type="button"
                className="menu-item"
                data-action="link"
                disabled={disabled}
                onClick={() => {
                  recordChatLinkAction(
                    chat.chat_url === null
                      ? 'add_link_clicked'
                      : 'change_link_clicked',
                  );
                  show('link');
                }}
              >
                <LinkIcon />
                <span className="menu-label">
                  {chat.chat_url === null
                    ? 'Add chat link…'
                    : 'Change chat link…'}
                </span>
              </button>
              <button
                type="button"
                className="menu-item"
                disabled={disabled}
                onClick={() => {
                  void change(
                    () => store.archive(chat.id, !chat.hidden),
                    chat.hidden
                      ? 'This task couldn’t be restored. Try again.'
                      : 'This task couldn’t be archived. Try again.',
                  );
                }}
              >
                <ArchiveIcon />
                <span className="menu-label">
                  {chat.hidden ? 'Unarchive' : 'Archive'}
                </span>
              </button>
              <hr className="menu-separator" />
              <button
                type="button"
                className="menu-item danger"
                data-action="delete"
                disabled={disabled}
                onClick={() => {
                  show('delete');
                }}
              >
                <TrashIcon />
                <span className="menu-label">
                  Delete task…
                  <span className="menu-subtitle">
                    Your chat stays in the AI app
                  </span>
                </span>
              </button>
            </div>
          ) : null}
          {view === 'link' ? (
            <ChatLinkForm
              current={chat.chat_url}
              pending={pending}
              online={online}
              onSave={(url) => {
                void change(
                  () => store.linkChat(chat.id, url),
                  url === null
                    ? 'The chat link couldn’t be removed. Try again.'
                    : 'The chat link couldn’t be saved. Try again.',
                );
              }}
              onCancel={() => {
                show('menu', '[data-action="link"]');
              }}
            />
          ) : null}
          {view === 'delete' ? (
            <div className="popup-panel">
              <h2 id={`${id}-delete-title`} className="popup-title">
                Delete this task?
              </h2>
              <p className="popup-subject">{chat.task}</p>
              <p id={`${id}-delete-body`} className="popup-body">
                This removes the task and its screenshots from your Ventrilo
                account and from the browsers that saved them. A browser that’s
                offline removes its copy the next time it connects.
              </p>
              <p id={`${id}-delete-kept`} className="popup-kept">
                <CheckIcon />
                Your chat in the AI app stays.
              </p>
              <p id={`${id}-delete-final`} className="popup-note">
                This can’t be undone.
              </p>
              <div className="popup-actions">
                <button
                  type="button"
                  className="ghost"
                  autoFocus
                  disabled={pending}
                  onClick={() => {
                    show('menu', '[data-action="delete"]');
                  }}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="destructive"
                  aria-busy={pending}
                  disabled={disabled}
                  onClick={() => {
                    void change(
                      () => store.deleteChat(chat.id, chat.createdRevision),
                      'Something went wrong while deleting. Check whether the task is still listed.',
                    );
                  }}
                >
                  {pending ? 'Deleting…' : 'Delete task'}
                </button>
              </div>
            </div>
          ) : null}
          {error === null ? null : (
            <p className="popup-error" role="alert">
              {error}
            </p>
          )}
        </div>,
        document.body,
      )}
    </div>
  );
}
