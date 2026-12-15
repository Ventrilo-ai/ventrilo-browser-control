// The chat a task returns to: where it opens and how a person sets it.
import {
  useId,
  useState,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
} from 'react';
import { recordChatLinkAction } from './client.ts';
import { chatUrlSchema } from '../../src/monitor/index.ts';
import { LinkIcon, OpenIcon } from './icons.tsx';

export function recordChatActivation(
  event: MouseEvent<HTMLAnchorElement>,
): void {
  if (event.button === 0 || event.button === 1)
    recordChatLinkAction('open_chat_clicked');
}

export function OpenChat({
  url,
  className,
  label = 'Open chat',
}: {
  readonly url: string;
  readonly className: string;
  readonly label?: ReactNode;
}): ReactElement {
  return (
    <a
      className={className}
      onClick={recordChatActivation}
      onAuxClick={recordChatActivation}
      href={url}
      target="_blank"
      rel="noopener noreferrer"
    >
      {label}
      <OpenIcon />
    </a>
  );
}

/** Validates locally; the owner saves, reports request failures and closes. */
export function ChatLinkForm({
  current,
  pending,
  online,
  onSave,
  onCancel,
}: {
  readonly current: string | null;
  readonly pending: boolean;
  readonly online: boolean;
  readonly onSave: (url: string | null) => void;
  readonly onCancel: () => void;
}): ReactElement {
  const id = useId();
  const [draft, setDraft] = useState(current ?? '');
  const [invalid, setInvalid] = useState(false);
  const trimmed = draft.trim();

  return (
    <form
      className="popup-panel"
      noValidate
      aria-labelledby={`${id}-title`}
      onSubmit={(event) => {
        event.preventDefault();
        const parsed = chatUrlSchema.safeParse(draft);
        if (!parsed.success) {
          setInvalid(true);
          return;
        }
        onSave(parsed.data);
      }}
    >
      <h2 id={`${id}-title`} className="popup-title">
        {current === null ? 'Add a chat link' : 'Chat link'}
      </h2>
      <p className="popup-body">
        Paste the link to the chat where this task started, so you can jump back
        to it from here.
      </p>
      <div className="link-field" data-invalid={invalid ? '' : undefined}>
        <LinkIcon />
        <input
          id={id}
          type="url"
          inputMode="url"
          autoFocus
          autoComplete="off"
          spellCheck={false}
          maxLength={2048}
          value={draft}
          placeholder="Paste a chat link"
          aria-label="Chat link"
          aria-invalid={invalid}
          aria-describedby={invalid ? `${id}-error` : undefined}
          readOnly={pending}
          onFocus={(event) => {
            event.currentTarget.select();
          }}
          onInput={(event) => {
            if (
              event.nativeEvent instanceof InputEvent &&
              event.nativeEvent.inputType === 'insertFromPaste'
            )
              recordChatLinkAction('link_pasted');
          }}
          onChange={(event) => {
            setDraft(event.currentTarget.value);
            setInvalid(false);
          }}
        />
      </div>
      {invalid ? (
        <p id={`${id}-error`} className="field-error" role="alert">
          That doesn’t look like a chat link. Copy it from your browser’s
          address bar and try again.
        </p>
      ) : null}
      <div className="popup-actions">
        {current === null ? null : (
          <button
            type="button"
            className="ghost danger popup-aside"
            disabled={pending || !online}
            onClick={() => {
              onSave(null);
            }}
          >
            Remove
          </button>
        )}
        <button
          type="button"
          className="ghost"
          disabled={pending}
          onClick={onCancel}
        >
          Cancel
        </button>
        <button
          type="submit"
          className="primary"
          disabled={pending || !online || trimmed === '' || trimmed === current}
        >
          {pending ? 'Saving…' : 'Save'}
        </button>
      </div>
    </form>
  );
}
