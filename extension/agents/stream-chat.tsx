// Live multi-agent stream chat and MCP Events steering composer: a single
// chronological feed of browser steps and steering callouts across every agent
// in the task family, with click-to-seek and a client-gated @mention + voice
// composer that enables messaging only for MCP Events-capable clients.
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
} from 'react';
import {
  formatUnsupportedSteeringMessage,
  hostSupportsMcpEvents,
  type ActivityDirective,
  type HistoryEntry,
} from '../../src/monitor/index.ts';
import { describeActivity } from '../agent-activity.ts';
import { CrownIcon, MicIcon } from './icons.tsx';
import type { MonitorStore } from './state.ts';
import type { MonitorSurface } from './surface.ts';
import { agentColorSlot, isMainAgent, type NumberedAgent } from './team.ts';
import {
  parseVoiceSteering,
  resolveSteerTargets,
  startMediaCapture,
  startWebSpeech,
  supportsCloudflareStt,
  supportsMediaRecording,
  supportsWebSpeech,
  transcribeAudioBlob,
  type MediaCaptureSession,
  type SteerTarget,
  type WebSpeechSession,
} from './voice-steer.ts';

export type VoiceActivityBanner =
  | { readonly phase: 'listening'; readonly spoken: string }
  | { readonly phase: 'transcribing'; readonly spoken: string }
  | {
      readonly phase: 'sending';
      readonly spoken: string;
      readonly targetLabel: string;
    }
  | {
      readonly phase: 'sent';
      readonly spoken: string;
      readonly targetLabel: string;
    }
  | {
      readonly phase: 'error';
      readonly spoken: string;
      readonly detail: string;
    };

export type SteeringSupport =
  | { readonly supported: true; readonly subscribed: boolean }
  | {
      readonly supported: false;
      readonly clientName: string;
      readonly message: string;
    };

/**
 * Determines whether the task family's client supports MCP Events steering
 * from Monitor. Enables messaging for ChatGPT or any client with an active
 * `ventrilo.monitor.directive` webhook subscription; returns a client-specific
 * notice for clients that do not yet support MCP Events.
 */
export function steeringSupportFor(
  agents: readonly NumberedAgent[],
): SteeringSupport {
  const subscribed = agents.some(
    (agent) => agent.member.chat.mcpEventsSubscribed === true,
  );
  if (subscribed) return { supported: true, subscribed: true };

  const primary =
    agents.find((agent) => isMainAgent(agent.member)) ?? agents[0];
  if (primary === undefined) {
    return {
      supported: false,
      clientName: 'This AI app',
      message: formatUnsupportedSteeringMessage('This AI app'),
    };
  }
  const { chat, agent } = primary.member;
  if (hostSupportsMcpEvents(chat.host, chat.agent)) {
    return { supported: true, subscribed: false };
  }
  const clientName =
    chat.host ??
    (agent.filter !== '' && agent.filter !== 'Unidentified'
      ? agent.filter
      : 'This AI app');
  return {
    supported: false,
    clientName,
    message: formatUnsupportedSteeringMessage(clientName),
  };
}

export interface StreamChatPanelProps {
  readonly agents: readonly NumberedAgent[];
  readonly frames: readonly HistoryEntry[];
  readonly viewing?: string | undefined;
  readonly activeEntryId?: string | undefined;
  readonly defaultTarget?: SteerTarget | undefined;
  readonly online?: boolean | undefined;
  readonly surface?: MonitorSurface | undefined;
  readonly store?: Pick<MonitorStore, 'changeActivityControl'> | undefined;
  readonly onBannerChange?:
    ((banner: VoiceActivityBanner | null) => void) | undefined;
  readonly onSelectFrame: (chatId: string, entryId: string) => void;
  readonly onSelectAgent?: ((chatId: string) => void) | undefined;
}

const maxFeedItems = 120;
const bottomPinThresholdPx = 36;
const activeMentionPattern = /(?:^|\s)(@([a-zA-Z0-9 -]{0,20}))$/u;
const completedMentionQueryPattern = /^(?:main|all|agent\s*\d+)\s/iu;

export type StreamChatItem =
  | {
      readonly id: string;
      readonly kind: 'step';
      readonly entryId: string;
      readonly chatId: string;
      readonly author: string;
      readonly colorSlot: number;
      readonly isMain: boolean;
      readonly message: string;
      readonly timestamp: number;
    }
  | {
      readonly id: string;
      readonly kind: 'directive';
      readonly chatId: string;
      readonly author: string;
      readonly colorSlot: number;
      readonly isMain: boolean;
      readonly message: string;
      readonly timestamp: number;
      readonly state: ActivityDirective['state'];
    };

interface MentionCandidate {
  readonly id: string;
  readonly label: string;
  readonly insertText: string;
  readonly detail: string;
  readonly colorSlot: number | null;
  readonly isMain: boolean;
  readonly searchText: string;
}

interface ActiveMention {
  readonly start: number;
  readonly query: string;
}

function formatStepMessage(entry: HistoryEntry): string {
  const caption = entry.caption?.trim() ?? '';
  if (caption !== '') return caption;
  const captionTitle = entry.caption_title?.trim() ?? '';
  if (captionTitle !== '') return captionTitle;
  const pageTitle = entry.title.trim();
  if (pageTitle !== '') return pageTitle;
  const operation = entry.operation.trim();
  return operation === '' ? '' : describeActivity(operation);
}

function formatDirectiveMessage(directive: ActivityDirective): string {
  switch (directive.state) {
    case 'pending': {
      const instruction = directive.instruction.trim();
      return instruction === '' ? '' : `Steered → “${instruction}”`;
    }
    case 'delivered':
    case 'acknowledged': {
      return (directive.reply ?? directive.instruction).trim();
    }
  }
}

export function buildFeedItems(
  numbered: readonly NumberedAgent[],
  frames: readonly HistoryEntry[],
): readonly StreamChatItem[] {
  const byChatId = new Map<string, NumberedAgent>();
  for (const agent of numbered) {
    byChatId.set(agent.member.chat.id, agent);
  }

  const items: StreamChatItem[] = [];

  for (const entry of frames) {
    const agent = byChatId.get(entry.thread);
    if (agent === undefined) continue;
    const message = formatStepMessage(entry);
    if (message === '') continue;
    items.push({
      id: `step:${entry.id}`,
      kind: 'step',
      entryId: entry.id,
      chatId: agent.member.chat.id,
      author: agent.shortLabel,
      colorSlot: agentColorSlot(agent.index),
      isMain: isMainAgent(agent.member),
      message,
      timestamp: entry.observedAt,
    });
  }

  for (const agent of numbered) {
    const directive = agent.member.chat.directive;
    if (directive === undefined) continue;
    const message = formatDirectiveMessage(directive);
    if (message === '') continue;
    items.push({
      id: `directive:${agent.member.chat.id}:${directive.id}`,
      kind: 'directive',
      chatId: agent.member.chat.id,
      author: agent.shortLabel,
      colorSlot: agentColorSlot(agent.index),
      isMain: isMainAgent(agent.member),
      message,
      timestamp: directive.updatedAt,
      state: directive.state,
    });
  }

  items.sort((a, b) => {
    if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
    return a.id.localeCompare(b.id);
  });

  return items.length > maxFeedItems ? items.slice(-maxFeedItems) : items;
}

function isNearBottom(element: HTMLElement): boolean {
  return (
    element.scrollHeight - element.scrollTop - element.clientHeight <
    bottomPinThresholdPx
  );
}

function matchActiveMention(draft: string): ActiveMention | null {
  const match = activeMentionPattern.exec(draft);
  if (match === null) return null;
  const token = match[1];
  const query = match[2];
  if (token === undefined || query === undefined) return null;
  if (completedMentionQueryPattern.test(query)) return null;
  return { start: draft.length - token.length, query };
}

function buildMentionCandidates(
  numbered: readonly NumberedAgent[],
): readonly MentionCandidate[] {
  const items: MentionCandidate[] = numbered.map((agent) => {
    const indexTokens =
      agent.index === 0
        ? 'main'
        : `agent${String(agent.index)} ${String(agent.index)}`;
    return {
      id: agent.member.chat.id,
      label: `@${agent.shortLabel}`,
      insertText: `@${agent.shortLabel} `,
      detail: agent.member.chat.task.trim(),
      colorSlot: agentColorSlot(agent.index),
      isMain: isMainAgent(agent.member),
      searchText:
        `${agent.shortLabel} ${indexTokens} ${agent.member.chat.task}`.toLowerCase(),
    };
  });
  items.push({
    id: 'all',
    label: '@all',
    insertText: '@all ',
    detail: 'Broadcast to all agents',
    colorSlot: null,
    isMain: false,
    searchText: 'all everyone everybody broadcast all agents',
  });
  return items;
}

function filterMentionCandidates(
  candidates: readonly MentionCandidate[],
  query: string,
): readonly MentionCandidate[] {
  const needle = query.trim().toLowerCase();
  if (needle === '') return candidates;
  return candidates.filter((candidate) =>
    candidate.searchText.includes(needle),
  );
}

interface DraftSegment {
  readonly key: string;
  readonly text: string;
  readonly mention: boolean;
  readonly colorSlot: string | undefined;
}

const inlineMentionPattern =
  /(^|[^A-Za-z0-9_])(@(?:main(?:[\s-]+agent)?|all|everyone|agent(?:\s+|[-#])?\d+))(?=$|[^A-Za-z0-9_])/giu;

function resolveInlineMentionColor(
  token: string,
  numbered: readonly NumberedAgent[],
): { readonly matched: boolean; readonly colorSlot: string | undefined } {
  const lower = token.toLowerCase();
  if (lower.startsWith('@main')) {
    return { matched: true, colorSlot: '0' };
  }
  if (lower === '@all' || lower === '@everyone') {
    return { matched: true, colorSlot: undefined };
  }
  const numMatch = /^@agent(?:\s+|[-#])?(\d+)$/iu.exec(token);
  if (numMatch === null) return { matched: false, colorSlot: undefined };
  const idx = Number(numMatch[1]);
  const found = numbered.find((agent) => agent.index === idx);
  if (found === undefined) return { matched: false, colorSlot: undefined };
  return { matched: true, colorSlot: String(agentColorSlot(found.index)) };
}

function splitHighlightedDraft(
  draft: string,
  numbered: readonly NumberedAgent[],
): readonly DraftSegment[] {
  if (draft === '') return [];
  const segments: DraftSegment[] = [];
  let cursor = 0;
  inlineMentionPattern.lastIndex = 0;
  let match = inlineMentionPattern.exec(draft);
  while (match !== null) {
    const lead = match[1] ?? '';
    const token = match[2] ?? '';
    const tokenStart = match.index + lead.length;
    const tokenEnd = tokenStart + token.length;
    const resolved = resolveInlineMentionColor(token, numbered);
    if (resolved.matched) {
      if (tokenStart > cursor) {
        segments.push({
          key: `t:${String(cursor)}`,
          text: draft.slice(cursor, tokenStart),
          mention: false,
          colorSlot: undefined,
        });
      }
      segments.push({
        key: `m:${String(tokenStart)}`,
        text: token,
        mention: true,
        colorSlot: resolved.colorSlot,
      });
      cursor = tokenEnd;
    }
    match = inlineMentionPattern.exec(draft);
  }
  if (cursor < draft.length) {
    segments.push({
      key: `t:${String(cursor)}`,
      text: draft.slice(cursor),
      mention: false,
      colorSlot: undefined,
    });
  }
  return segments;
}

function ArrowUpIcon(): ReactElement {
  return (
    <svg
      className="ui-icon"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 19V5" />
      <path d="m5 12 7-7 7 7" />
    </svg>
  );
}

export function VoiceActivityIsland({
  banner,
}: {
  readonly banner: VoiceActivityBanner;
}): ReactElement {
  let label: string;
  switch (banner.phase) {
    case 'listening':
      label = banner.spoken === '' ? 'Listening…' : banner.spoken;
      break;
    case 'transcribing':
      label = 'Transcribing…';
      break;
    case 'sending':
      label = `Sending to ${banner.targetLabel}…`;
      break;
    case 'sent':
      label = `Sent to ${banner.targetLabel}`;
      break;
    case 'error':
      label = banner.detail;
      break;
  }
  return (
    <div
      className="voice-island"
      data-phase={banner.phase}
      role={banner.phase === 'error' ? 'alert' : 'status'}
      aria-live="polite"
    >
      <span className="voice-island-dot" aria-hidden="true" />
      <span className="voice-island-text">{label}</span>
    </div>
  );
}

function StreamChatRow({
  item,
  active,
  exactStep,
  onSelectFrame,
  onSelectAgent,
}: {
  readonly item: StreamChatItem;
  readonly active: boolean;
  readonly exactStep: boolean;
  readonly onSelectFrame: (chatId: string, entryId: string) => void;
  readonly onSelectAgent?: ((chatId: string) => void) | undefined;
}): ReactElement {
  const className =
    item.kind === 'directive'
      ? 'stream-chat-row stream-chat-callout'
      : 'stream-chat-row';
  const directiveState = item.kind === 'directive' ? item.state : undefined;

  return (
    <li>
      <button
        type="button"
        className={className}
        data-kind={item.kind}
        data-state={directiveState}
        data-active={active ? '' : undefined}
        data-agent-color={String(item.colorSlot)}
        aria-current={exactStep ? 'step' : undefined}
        onClick={() => {
          if (item.kind === 'step') onSelectFrame(item.chatId, item.entryId);
          else onSelectAgent?.(item.chatId);
        }}
      >
        <span className="stream-chat-badge" aria-hidden="true">
          {item.isMain ? <CrownIcon /> : <span className="stream-chat-dot" />}
        </span>
        <span className="stream-chat-body">
          <span className="stream-chat-author">{item.author}</span>{' '}
          <span className="stream-chat-msg">{item.message}</span>
        </span>
      </button>
    </li>
  );
}

function MentionBadge({
  candidate,
}: {
  readonly candidate: MentionCandidate;
}): ReactElement {
  if (candidate.isMain) return <CrownIcon />;
  if (candidate.colorSlot === null) {
    return <span className="stream-chat-dot stream-chat-dot-all" />;
  }
  return <span className="stream-chat-dot" />;
}

export interface SteerComposerProps {
  readonly numbered: readonly NumberedAgent[];
  readonly defaultTarget: SteerTarget;
  readonly online: boolean;
  readonly surface: MonitorSurface;
  readonly store: Pick<MonitorStore, 'changeActivityControl'>;
  readonly onBannerChange: (banner: VoiceActivityBanner | null) => void;
  readonly onSent?: (() => void) | undefined;
  readonly allowMentions?: boolean | undefined;
}

export function SteerComposer({
  numbered,
  defaultTarget,
  online,
  surface,
  store,
  onBannerChange,
  onSent,
  allowMentions = numbered.length > 1,
}: SteerComposerProps): ReactElement {
  const inputId = useId();
  const listboxId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const mirrorRef = useRef<HTMLDivElement>(null);

  const [draft, setDraft] = useState('');
  const [mentionIndex, setMentionIndex] = useState(0);
  const [dismissedDraft, setDismissedDraft] = useState<string | null>(null);
  const [phase, setPhase] = useState<
    'idle' | 'listening' | 'transcribing' | 'sending'
  >('idle');

  const speechRef = useRef<WebSpeechSession | null>(null);
  const mediaRef = useRef<MediaCaptureSession | null>(null);
  const captureSeqRef = useRef(0);
  const latestTranscriptRef = useRef('');
  const spokenPrefixRef = useRef('');

  const support = steeringSupportFor(numbered);

  const useCloudflare =
    surface.kind === 'web' &&
    supportsCloudflareStt() &&
    supportsMediaRecording();
  const useWebSpeech = surface.kind === 'web' && supportsWebSpeech();
  const canDictate = support.supported && (useCloudflare || useWebSpeech);
  const busy = phase === 'transcribing' || phase === 'sending';

  useEffect(() => {
    return () => {
      captureSeqRef.current += 1;
      speechRef.current?.abort();
      mediaRef.current?.cancel();
    };
  }, []);

  function syncMirrorScroll(): void {
    const input = inputRef.current;
    const mirror = mirrorRef.current;
    if (input !== null && mirror !== null) {
      mirror.scrollLeft = input.scrollLeft;
    }
  }

  useLayoutEffect(() => {
    syncMirrorScroll();
  }, [draft]);

  if (!support.supported) {
    return (
      <div className="stream-chat-composer">
        <div
          className="stream-chat-card stream-chat-card-unsupported"
          data-disabled=""
          data-unsupported=""
        >
          <p
            id={inputId}
            className="stream-chat-input-unsupported"
            aria-disabled="true"
          >
            {support.message}
          </p>
          <div className="stream-chat-card-bar">
            {allowMentions ? (
              <button
                type="button"
                className="stream-chat-at"
                aria-label="Mention an agent"
                disabled
              >
                <span className="stream-chat-at-sigil" aria-hidden="true">
                  @
                </span>
                <span>Mention</span>
              </button>
            ) : null}
            <div className="stream-chat-card-actions">
              <button
                type="button"
                className="stream-chat-send"
                aria-label="Messaging unavailable for this AI app"
                disabled
              >
                <ArrowUpIcon />
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const activeMention =
    !allowMentions || dismissedDraft === draft
      ? null
      : matchActiveMention(draft);
  const allCandidates = allowMentions ? buildMentionCandidates(numbered) : [];
  const mentionCandidates =
    activeMention === null
      ? []
      : filterMentionCandidates(allCandidates, activeMention.query);
  const mentionOpen = activeMention !== null && mentionCandidates.length > 0;
  const clampedMentionIndex =
    mentionCandidates.length === 0
      ? 0
      : Math.min(mentionIndex, mentionCandidates.length - 1);
  const activeCandidate = mentionOpen
    ? mentionCandidates[clampedMentionIndex]
    : undefined;

  const defaultAgent =
    defaultTarget.kind === 'agent'
      ? numbered.find((agent) => agent.member.chat.id === defaultTarget.chatId)
      : undefined;
  const defaultAgentLabel = defaultAgent?.shortLabel;
  const anyActiveAgent = numbered.some(
    (agent) =>
      agent.member.chat.control?.state === 'working' ||
      agent.member.status === 'live',
  );
  const defaultAgentActive =
    defaultAgent === undefined
      ? anyActiveAgent
      : defaultAgent.member.chat.control?.state === 'working' ||
        defaultAgent.member.status === 'live';
  const composerEnabled = online && anyActiveAgent && !busy;

  const primaryAgent =
    numbered.find((agent) => isMainAgent(agent.member)) ?? numbered[0];
  const singleClientLabel =
    primaryAgent?.member.chat.host ??
    (primaryAgent !== undefined &&
    primaryAgent.member.agent.filter !== '' &&
    primaryAgent.member.agent.filter !== 'Unidentified'
      ? primaryAgent.member.agent.filter
      : 'agent');

  let placeholder = allowMentions
    ? 'Message agents or type @ to mention'
    : `Message ${singleClientLabel}…`;
  if (!anyActiveAgent) {
    placeholder = allowMentions
      ? 'Task finished — no active agents'
      : 'Task finished';
  } else if (allowMentions && defaultAgentLabel !== undefined) {
    placeholder = defaultAgentActive
      ? `Message ${defaultAgentLabel}`
      : `${defaultAgentLabel} finished — @mention a live agent`;
  }
  let inputLabel = 'Message this agent';
  if (allowMentions) {
    inputLabel =
      defaultAgentLabel === undefined
        ? 'Message agents or type @ to mention a specific agent'
        : `Message ${defaultAgentLabel} directly`;
  }

  const trimmedDraft = draft.trim();
  const draftSegments = allowMentions
    ? splitHighlightedDraft(draft, numbered)
    : [];
  const targetPreview =
    trimmedDraft === ''
      ? null
      : resolveSteerTargets(
          allowMentions
            ? parseVoiceSteering(trimmedDraft, numbered, defaultTarget).target
            : defaultTarget,
          numbered,
        );
  const canSendCurrent =
    composerEnabled &&
    trimmedDraft !== '' &&
    (targetPreview ?? []).some(
      (agent) =>
        agent.member.chat.control?.state === 'working' ||
        agent.member.status === 'live',
    );

  function triggerAtMention(): void {
    if (!composerEnabled) return;
    const sep = draft !== '' && !draft.endsWith(' ') ? ' ' : '';
    const next = `${draft}${sep}@`;
    setDraft(next);
    setMentionIndex(0);
    setDismissedDraft(null);
    inputRef.current?.focus();
  }

  function combineSpoken(transcript: string): string {
    const spoken = transcript.trim();
    const prefix = spokenPrefixRef.current;
    if (prefix === '') return spoken;
    if (spoken === '') return prefix;
    return `${prefix} ${spoken}`;
  }

  function acceptMention(candidate: MentionCandidate): void {
    if (activeMention === null) return;
    const next = `${draft.slice(0, activeMention.start)}${candidate.insertText}`;
    setDraft(next);
    setMentionIndex(0);
    setDismissedDraft(null);
    inputRef.current?.focus();
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (!mentionOpen) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setMentionIndex((current) => (current + 1) % mentionCandidates.length);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      setMentionIndex(
        (current) =>
          (current - 1 + mentionCandidates.length) % mentionCandidates.length,
      );
      return;
    }
    if (event.key === 'Enter' || event.key === 'Tab') {
      if (activeCandidate === undefined) return;
      event.preventDefault();
      acceptMention(activeCandidate);
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      setDismissedDraft(draft);
    }
  }

  async function sendInstruction(
    rawText: string,
    source: 'chat' | 'voice',
  ): Promise<void> {
    const trimmed = rawText.trim();
    const parsed = allowMentions
      ? parseVoiceSteering(trimmed, numbered, defaultTarget)
      : {
          target: defaultTarget,
          targetLabel: 'Agent',
          instruction: trimmed,
          matchedByVoice: false,
        };
    if (parsed.instruction === '') {
      onBannerChange({
        phase: 'error',
        spoken: trimmed,
        detail:
          source === 'voice'
            ? 'No speech detected. Try again.'
            : 'Enter a message to send.',
      });
      setPhase('idle');
      return;
    }
    const recipients = resolveSteerTargets(parsed.target, numbered).filter(
      (agent) =>
        agent.member.chat.control?.state === 'working' ||
        agent.member.status === 'live',
    );
    if (recipients.length === 0) {
      onBannerChange({
        phase: 'error',
        spoken: trimmed,
        detail: 'No active agent is running to receive that message.',
      });
      setPhase('idle');
      return;
    }
    setPhase('sending');
    onBannerChange({
      phase: 'sending',
      spoken: trimmed,
      targetLabel: parsed.targetLabel,
    });
    try {
      for (const recipient of recipients) {
        await store.changeActivityControl({
          chat: recipient.member.chat.id,
          createdRevision: recipient.member.chat.createdRevision,
          action: 'steer',
          instruction: parsed.instruction.slice(0, 600),
        });
      }
      setDraft('');
      setMentionIndex(0);
      setDismissedDraft(null);
      onBannerChange({
        phase: 'sent',
        spoken: trimmed,
        targetLabel: parsed.targetLabel,
      });
      onSent?.();
    } catch (cause) {
      console.error(new Error('Could not send chat steering.', { cause }));
      onBannerChange({
        phase: 'error',
        spoken: trimmed,
        detail:
          cause instanceof Error && cause.message !== ''
            ? cause.message
            : 'Could not send message. Check connection and try again.',
      });
    } finally {
      setPhase('idle');
    }
  }

  async function finishRecorded(recorder: MediaCaptureSession): Promise<void> {
    setPhase('transcribing');
    const interim = combineSpoken(latestTranscriptRef.current);
    onBannerChange({ phase: 'transcribing', spoken: interim });
    try {
      const blob = await recorder.stop();
      const result = await transcribeAudioBlob(blob);
      const text = result.text.trim();
      const transcript =
        text === '' ? latestTranscriptRef.current.trim() : text;
      const combined = combineSpoken(transcript);
      setDraft(combined);
      await sendInstruction(combined, 'voice');
    } catch (cause) {
      console.error(new Error('Cloudflare Whisper STT failed.', { cause }));
      const fallback = combineSpoken(latestTranscriptRef.current);
      if (fallback !== '') {
        setDraft(fallback);
        await sendInstruction(fallback, 'voice');
        return;
      }
      setPhase('idle');
      onBannerChange({
        phase: 'error',
        spoken: '',
        detail: 'Transcription failed. Try speaking again.',
      });
    }
  }

  async function startCaptureIfSupported(seq: number): Promise<boolean> {
    if (!useCloudflare) return false;
    try {
      const session = await startMediaCapture(() => {
        if (captureSeqRef.current !== seq) return;
        captureSeqRef.current += 1;
        speechRef.current?.stop();
        speechRef.current = null;
        const active = mediaRef.current;
        mediaRef.current = null;
        if (active !== null) void finishRecorded(active);
      });
      if (captureSeqRef.current !== seq) {
        session.cancel();
        return false;
      }
      mediaRef.current = session;
      return true;
    } catch (cause) {
      if (captureSeqRef.current !== seq) return false;
      console.error(new Error('Microphone capture unavailable.', { cause }));
      if (!useWebSpeech) {
        setPhase('idle');
        onBannerChange({
          phase: 'error',
          spoken: '',
          detail: 'Microphone access was denied.',
        });
      }
      return false;
    }
  }

  function handleSpeechEnd(): void {
    speechRef.current = null;
    if (mediaRef.current !== null) return;
    setPhase((current) => (current === 'listening' ? 'idle' : current));
  }

  function startSpeechIfSupported(): void {
    if (!useWebSpeech) return;
    speechRef.current = startWebSpeech({
      onTranscript: (text) => {
        latestTranscriptRef.current = text;
        const combined = combineSpoken(text);
        setDraft(combined);
        onBannerChange({ phase: 'listening', spoken: combined });
      },
      onError: (code) => {
        if (code === 'no-speech' || code === 'aborted') return;
        if (mediaRef.current !== null) return;
        setPhase('idle');
        onBannerChange({
          phase: 'error',
          spoken: '',
          detail: `Speech error (${code}).`,
        });
      },
      onEnd: handleSpeechEnd,
    });
  }

  async function toggleMic(): Promise<void> {
    if (!online) return;
    if (phase === 'listening') {
      captureSeqRef.current += 1;
      speechRef.current?.stop();
      speechRef.current = null;
      const recorder = mediaRef.current;
      mediaRef.current = null;
      if (recorder !== null) {
        await finishRecorded(recorder);
        return;
      }
      const combined = combineSpoken(latestTranscriptRef.current);
      setDraft(combined);
      await sendInstruction(combined, 'voice');
      return;
    }
    if (phase !== 'idle') return;
    const seq = ++captureSeqRef.current;
    latestTranscriptRef.current = '';
    spokenPrefixRef.current = draft.trim();
    setPhase('listening');
    onBannerChange({ phase: 'listening', spoken: '' });
    const mediaOk = await startCaptureIfSupported(seq);
    if (captureSeqRef.current !== seq) return;
    if (!mediaOk && !useWebSpeech) return;
    startSpeechIfSupported();
  }

  async function handleSubmit(): Promise<void> {
    if (!online || busy) return;
    if (phase === 'listening') {
      captureSeqRef.current += 1;
      speechRef.current?.abort();
      speechRef.current = null;
      mediaRef.current?.cancel();
      mediaRef.current = null;
    }
    if (draft.trim() === '') return;
    await sendInstruction(draft, 'chat');
  }

  const mirrorContent = allowMentions
    ? draftSegments.map((segment) =>
        segment.mention ? (
          <span
            key={segment.key}
            className="stream-chat-inline-mention"
            data-agent-color={segment.colorSlot}
          >
            {segment.text}
          </span>
        ) : (
          <span key={segment.key}>{segment.text}</span>
        ),
      )
    : draft;

  return (
    <form
      className="stream-chat-composer"
      onSubmit={(event) => {
        event.preventDefault();
        void handleSubmit();
      }}
    >
      {mentionOpen ? (
        <div
          id={listboxId}
          className="stream-chat-mentions"
          role="listbox"
          aria-label="Mention an agent"
        >
          {mentionCandidates.map((candidate, index) => {
            const selected = index === clampedMentionIndex;
            return (
              <button
                key={candidate.id}
                id={`${listboxId}-${candidate.id}`}
                type="button"
                role="option"
                tabIndex={-1}
                aria-selected={selected}
                className="stream-chat-mention-item"
                data-selected={selected ? '' : undefined}
                data-agent-color={
                  candidate.colorSlot === null
                    ? undefined
                    : String(candidate.colorSlot)
                }
                onMouseDown={(event) => {
                  event.preventDefault();
                  acceptMention(candidate);
                }}
              >
                <span className="stream-chat-badge" aria-hidden="true">
                  <MentionBadge candidate={candidate} />
                </span>
                <span className="stream-chat-mention-label">
                  {candidate.label}
                </span>
                {candidate.detail === '' ? null : (
                  <span className="stream-chat-mention-detail">
                    {candidate.detail}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      ) : null}
      <div
        className="stream-chat-card"
        data-disabled={!anyActiveAgent ? '' : undefined}
      >
        <label htmlFor={inputId} className="visually-hidden">
          {inputLabel}
        </label>
        <div className="stream-chat-input-overlay">
          <div
            ref={mirrorRef}
            className="stream-chat-input-mirror"
            aria-hidden="true"
          >
            {mirrorContent}
          </div>
          <input
            ref={inputRef}
            id={inputId}
            type="text"
            className="stream-chat-input"
            value={draft}
            placeholder={
              phase === 'listening' ? 'Listening… speak a message' : placeholder
            }
            autoComplete="off"
            role={allowMentions ? 'combobox' : undefined}
            aria-autocomplete={allowMentions ? 'list' : undefined}
            aria-expanded={allowMentions ? mentionOpen : undefined}
            aria-controls={allowMentions && mentionOpen ? listboxId : undefined}
            aria-activedescendant={
              allowMentions && activeCandidate !== undefined
                ? `${listboxId}-${activeCandidate.id}`
                : undefined
            }
            disabled={!composerEnabled}
            onChange={(event) => {
              setDraft(event.target.value);
              setMentionIndex(0);
              setDismissedDraft(null);
            }}
            onScroll={syncMirrorScroll}
            onKeyUp={syncMirrorScroll}
            onSelect={syncMirrorScroll}
            onKeyDown={handleKeyDown}
          />
        </div>
        <div className="stream-chat-card-bar">
          {allowMentions ? (
            <button
              type="button"
              className="stream-chat-at"
              aria-label="Mention an agent"
              disabled={!composerEnabled}
              onClick={triggerAtMention}
            >
              <span className="stream-chat-at-sigil" aria-hidden="true">
                @
              </span>
              <span>Mention</span>
            </button>
          ) : null}
          <div className="stream-chat-card-actions">
            {canDictate ? (
              <button
                type="button"
                className="stream-chat-mic"
                data-listening={phase === 'listening' ? '' : undefined}
                aria-pressed={phase === 'listening'}
                aria-busy={busy || undefined}
                aria-label={
                  phase === 'listening'
                    ? 'Stop voice input and send'
                    : 'Dictate message'
                }
                title={
                  phase === 'listening' ? 'Stop & send' : 'Speak a message'
                }
                disabled={!composerEnabled}
                onClick={() => {
                  void toggleMic();
                }}
              >
                <MicIcon />
              </button>
            ) : null}
            <button
              type="submit"
              className="stream-chat-send"
              data-ready={canSendCurrent ? '' : undefined}
              aria-label={
                phase === 'sending' ? 'Sending message' : 'Send message'
              }
              aria-busy={phase === 'sending' ? true : undefined}
              disabled={!canSendCurrent}
            >
              <ArrowUpIcon />
            </button>
          </div>
        </div>
      </div>
    </form>
  );
}

/**
 * Live chronological stream chat combining every agent's browser steps and
 * steering directives, with smart bottom-pin auto-scroll, exact-moment
 * click-to-seek, and a client-gated composer.
 */
export function StreamChatPanel({
  agents,
  frames,
  viewing,
  activeEntryId,
  defaultTarget = { kind: 'main' },
  online,
  surface,
  store,
  onBannerChange,
  onSelectFrame,
  onSelectAgent,
}: StreamChatPanelProps): ReactElement {
  const headingId = useId();
  const scrollRef = useRef<HTMLDivElement>(null);
  const pinnedToBottomRef = useRef(true);
  const [showJump, setShowJump] = useState(false);

  const items = useMemo(() => buildFeedItems(agents, frames), [agents, frames]);
  const runningCount = agents.filter(
    (agent) => agent.member.status === 'live',
  ).length;
  const totalCount = agents.length;

  const itemCount = items.length;
  const lastItem = items.at(-1);
  const lastItemKey =
    lastItem === undefined
      ? ''
      : `${lastItem.id}:${String(lastItem.timestamp)}:${lastItem.message}`;

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (element === null || !pinnedToBottomRef.current) return;
    element.scrollTop = element.scrollHeight;
  }, [itemCount, lastItemKey]);

  function handleScroll(): void {
    const element = scrollRef.current;
    if (element === null) return;
    const pinned = isNearBottom(element);
    pinnedToBottomRef.current = pinned;
    setShowJump((current) => (current === !pinned ? current : !pinned));
  }

  function jumpToBottom(): void {
    const element = scrollRef.current;
    if (element !== null) {
      element.scrollTop = element.scrollHeight;
    }
    pinnedToBottomRef.current = true;
    setShowJump(false);
  }

  const idleLabel =
    totalCount === 1 ? '1 agent' : `${String(totalCount)} agents`;

  return (
    <section className="side-panel stream-chat" aria-labelledby={headingId}>
      <div className="stream-chat-head">
        <h2 id={headingId} className="stream-chat-title">
          Live Chat
        </h2>
        <span className="stream-chat-meta">
          {runningCount > 0 ? (
            <>
              <span className="stream-chat-live-dot" aria-hidden="true" />
              {String(runningCount)} of {String(totalCount)} live
            </>
          ) : (
            idleLabel
          )}
        </span>
      </div>
      <div className="stream-chat-stage">
        <div
          ref={scrollRef}
          className="stream-chat-feed"
          role="log"
          aria-live="polite"
          onScroll={handleScroll}
        >
          {items.length === 0 ? (
            <p className="stream-chat-empty">
              Agent updates will stream here as they browse…
            </p>
          ) : (
            <ul className="stream-chat-list" role="list">
              {items.map((item) => {
                const exactStep =
                  activeEntryId !== undefined &&
                  item.kind === 'step' &&
                  item.entryId === activeEntryId;
                const active =
                  activeEntryId === undefined
                    ? viewing !== undefined && item.chatId === viewing
                    : exactStep;
                return (
                  <StreamChatRow
                    key={item.id}
                    item={item}
                    active={active}
                    exactStep={exactStep}
                    onSelectFrame={onSelectFrame}
                    onSelectAgent={onSelectAgent}
                  />
                );
              })}
            </ul>
          )}
        </div>
        {showJump ? (
          <button
            type="button"
            className="stream-chat-jump"
            onClick={jumpToBottom}
          >
            Jump to live
          </button>
        ) : null}
      </div>
      {online !== undefined &&
      surface !== undefined &&
      store !== undefined &&
      onBannerChange !== undefined ? (
        <SteerComposer
          numbered={agents}
          defaultTarget={defaultTarget}
          online={online}
          surface={surface}
          store={store}
          onBannerChange={onBannerChange}
          onSent={jumpToBottom}
        />
      ) : null}
    </section>
  );
}
