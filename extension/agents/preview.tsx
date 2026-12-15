// Task screenshots: the held screenshot with its placeholders, and Home's
// preview, which crossfades updates while live and replays on hover otherwise.
import {
  useContext,
  useEffect,
  useState,
  type HTMLAttributes,
  type ReactElement,
} from 'react';
import { AgentIcon } from './agent.tsx';
import { ImageIcon } from './icons.tsx';
import {
  markImageFailed,
  ScreenshotBrowsers,
  screenshotFailureMessage,
  useImage,
  useLatestImage,
  type ImageState,
} from './images.ts';
import { loadReplay, nextReplay, type Replay } from './replay.ts';
import type { MonitorStore } from './state.ts';
import type { AgentDisplay, Member } from './team.ts';
import type { HistoryEntry } from '../../src/monitor/index.ts';

type ShownEntry = Pick<HistoryEntry, 'id' | 'browser'>;

export function useScreenshotFailure(
  image: ImageState | null,
  browser: string | undefined,
): string | null {
  const browsers = useContext(ScreenshotBrowsers);
  return screenshotFailureMessage(image, browser, browsers);
}

/** A held screenshot with an explicit placeholder when there is none. */
export function Screenshot({
  entry,
  alt,
  empty,
  agent,
  compact = false,
  descriptionId,
}: {
  readonly entry: ShownEntry | null;
  readonly alt: string;
  readonly empty: string;
  readonly agent: AgentDisplay;
  /** Thumbnails too small for words describe the image state on their button. */
  readonly compact?: boolean;
  readonly descriptionId?: string | undefined;
}): ReactElement {
  const image = useLatestImage(entry?.id ?? null, entry?.browser);
  const failure = useScreenshotFailure(image, entry?.browser);
  const message = failure ?? (image?.state === 'loading' ? 'Loading…' : empty);
  let content: ReactElement;
  if (image?.state === 'ready') {
    content = (
      <img
        className="screenshot"
        src={image.url}
        alt={alt}
        onError={() => {
          markImageFailed(image.id, image.url);
        }}
      />
    );
  } else if (compact) {
    content = (
      <span
        className="screenshot-empty screenshot-compact"
        data-state={image?.state ?? 'none'}
        aria-hidden="true"
      >
        <ImageIcon unavailable={failure !== null} />
      </span>
    );
  } else {
    content = (
      <span className="screenshot-empty" data-state={image?.state ?? 'none'}>
        <AgentIcon family={agent.family} />
        <span>{message}</span>
      </span>
    );
  }
  return (
    <>
      {content}
      {descriptionId === undefined ? null : (
        <span className="visually-hidden" id={descriptionId}>
          {failure}
        </span>
      )}
    </>
  );
}

// Sampled frames per chat for the page's lifetime, until a newer screenshot
// arrives. Failed reads are forgotten so a later hover tries again.
const replays = new Map<
  string,
  { readonly latest: string; readonly frames: Promise<readonly HistoryEntry[]> }
>();

function replayFrames(
  chat: string,
  latest: string,
  store: MonitorStore,
): Promise<readonly HistoryEntry[]> {
  const cached = replays.get(chat);
  if (cached?.latest === latest) return cached.frames;
  const frames = loadReplay(chat, store.history);
  replays.set(chat, { latest, frames });
  void frames.catch(() => {
    if (replays.get(chat)?.frames === frames) replays.delete(chat);
  });
  return frames;
}

/**
 * One screenshot layered over the preview once it has loaded; until then the
 * layers below stay visible. `fade` crossfades it in when it appears or stops
 * being `pending`; pending frames load hidden.
 */
function Frame({
  entry,
  fade,
  pending = false,
}: {
  readonly entry: ShownEntry;
  readonly fade: boolean;
  readonly pending?: boolean;
}): ReactElement | null {
  const image = useImage(entry.id, 'normal', entry.browser);
  if (image?.state !== 'ready') return null;
  return (
    <img
      className="preview-frame"
      src={image.url}
      alt=""
      data-fade={fade ? '' : undefined}
      data-pending={pending ? '' : undefined}
      onError={() => {
        markImageFailed(image.id, image.url);
      }}
    />
  );
}

interface PreviewProps {
  readonly member: Member;
  readonly store: MonitorStore;
  /** The monitor's connection; replay pauses while it is down. */
  readonly online: boolean;
  /** The card or row is hovered or holds focus. */
  readonly replay: boolean;
  /** Both fill the container's frame; `row` thumbnails show icon-only placeholders. */
  readonly size: 'card' | 'row';
  /** Receives a description of why the screenshot is unavailable. */
  readonly descriptionId?: string | undefined;
}

/**
 * The `replay` signal for an entry: spread `handlers` on the card or row, and
 * pass `replay` to its preview.
 */
export function useReplayTrigger(): {
  readonly replay: boolean;
  readonly handlers: Pick<
    HTMLAttributes<HTMLElement>,
    'onPointerEnter' | 'onPointerLeave' | 'onFocus' | 'onBlur'
  >;
} {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  return {
    replay: hovered || focused,
    handlers: {
      onPointerEnter: () => {
        setHovered(true);
      },
      onPointerLeave: () => {
        setHovered(false);
      },
      onFocus: () => {
        setFocused(true);
      },
      onBlur: (event) => {
        if (!event.currentTarget.contains(event.relatedTarget))
          setFocused(false);
      },
    },
  };
}

/** A task's latest screenshot, live crossfades and hover replay. */
export function TaskPreview(props: PreviewProps): ReactElement {
  const { chat } = props.member;
  // A deleted and recreated task starts with fresh state.
  return (
    <Preview key={`${chat.id}:${String(chat.createdRevision)}`} {...props} />
  );
}

function Preview({
  member,
  store,
  online,
  replay: hovered,
  size,
  descriptionId,
}: PreviewProps): ReactElement {
  const { agent, chat } = member;
  const latest = chat.latestImage;
  const latestId = latest?.id ?? null;
  const live = member.status === 'live';
  // The screenshot it replaces stays under the newest one only while that one
  // loads or shows; a newest one that fails leaves its placeholder visible.
  const latestState = useImage(latestId, 'normal', latest?.browser)?.state;
  const fading = latestState === 'loading' || latestState === 'ready';

  // While live, the screenshot it replaces stays under the new one as it fades in.
  const [shown, setShown] = useState<{
    readonly current: HistoryEntry | null;
    readonly previous: HistoryEntry | null;
  }>({ current: latest, previous: null });
  if (
    (shown.current?.id ?? null) !== latestId ||
    (!live && shown.previous !== null)
  )
    setShown({
      current: latest,
      previous: live && shown.current?.id !== latestId ? shown.current : null,
    });

  const [replay, setReplay] = useState<Replay>({ phase: 'off' });
  const wanted = hovered && !live && latestId !== null;
  useEffect(() => {
    const step = nextReplay(replay, wanted, online);
    if (step === null) return undefined;
    let current = true;
    const { next } = step;
    const advance = async (): Promise<void> => {
      if (next !== 'load') {
        setReplay(next);
        return;
      }
      if (latestId === null) return;
      try {
        const frames = await replayFrames(chat.id, latestId, store);
        if (current && frames.length > 1)
          setReplay({ phase: 'playing', frames, at: 0 });
      } catch (cause) {
        console.warn(new Error('The task replay could not load.', { cause }));
      }
    };
    const timer = setTimeout(() => {
      void advance();
    }, step.after);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [replay, wanted, online, chat.id, latestId, store]);

  let layers: ReactElement[] = [];
  if (replay.phase !== 'off') {
    layers = replay.frames.map((entry, at) => (
      <Frame key={at} entry={entry} fade pending={at > replay.at} />
    ));
    if (replay.phase === 'returning' && latest !== null)
      layers.push(<Frame key="latest" entry={latest} fade />);
  } else if (live && fading && shown.previous !== null && latest !== null) {
    layers = [
      <Frame key={shown.previous.id} entry={shown.previous} fade={false} />,
      <Frame key={latest.id} entry={latest} fade />,
    ];
  }

  return (
    <div className="task-preview">
      <Screenshot
        entry={latest}
        alt={`${chat.task}: ${member.where}`}
        empty="Nothing to show yet"
        agent={agent}
        compact={size === 'row'}
        descriptionId={descriptionId}
      />
      {layers.length === 0 ? null : (
        <div className="preview-frames" aria-hidden="true">
          {layers}
        </div>
      )}
    </div>
  );
}
