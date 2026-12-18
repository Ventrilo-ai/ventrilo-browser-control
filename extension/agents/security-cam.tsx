import {
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type ReactElement,
} from 'react';
import type { HistoryEntry } from '../../src/monitor/index.ts';
import { CheckCircleIcon, CrownIcon, MicIcon } from './icons.tsx';
import { Screenshot } from './preview.tsx';
import { isMainAgent, type Member } from './team.ts';
import { numberFamilyAgents, type NumberedAgent } from './voice-steer.ts';

const subAgentColorCount = 8;
const toastDurationMs = 4500;
const errorToastDurationMs = 6000;
const burstWindowMs = 2500;

/**
 * Deterministic color slot in 0..8: 0 for the Main agent, 1..8 for sub-agents.
 */
export function agentColorSlot(index: number): number {
  if (!Number.isFinite(index) || index <= 0) return 0;
  return ((Math.floor(index) - 1) % subAgentColorCount) + 1;
}

export interface VoiceActivityBanner {
  readonly phase: 'listening' | 'transcribing' | 'sending' | 'sent' | 'error';
  readonly spoken: string;
  readonly targetLabel?: string | undefined;
  readonly detail?: string | undefined;
}

interface AriaNotifyDocument {
  ariaNotify?: (
    message: string,
    options?: { readonly priority?: 'normal' | 'high' },
  ) => void;
}

let sharedAudioContext: AudioContext | null = null;

function playSteerChime(kind: 'send' | 'confirm'): void {
  if (typeof window === 'undefined' || typeof AudioContext === 'undefined') {
    return;
  }
  try {
    sharedAudioContext ??= new AudioContext();
    const ctx = sharedAudioContext;
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => undefined);
    }
    const now = ctx.currentTime;
    const notes = kind === 'send' ? [523.25, 659.25] : [587.33, 880];
    const stepSeconds = kind === 'send' ? 0.055 : 0.075;
    const duration = kind === 'send' ? 0.14 : 0.22;
    const peakGain = kind === 'send' ? 0.04 : 0.05;
    for (const [index, freq] of notes.entries()) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      const start = now + index * stepSeconds;
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, start);
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(peakGain, start + 0.014);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(start + duration + 0.01);
    }
  } catch {
    // Optional audio cue; never fail UI updates when audio is unavailable.
  }
}

function announceWithAriaNotify(message: string): boolean {
  if (typeof document === 'undefined') return false;
  const doc: Document & AriaNotifyDocument = document;
  if (typeof doc.ariaNotify !== 'function') return false;
  try {
    doc.ariaNotify(message, { priority: 'normal' });
    return true;
  } catch {
    return false;
  }
}

interface AckToastState {
  readonly key: string;
  readonly label: string;
  readonly message: string;
  readonly chatId: string;
  readonly colorSlot: number;
  readonly at: number;
  readonly count: number;
}

interface ActiveIslandToast {
  readonly key: string;
  readonly tone:
    'listening' | 'transcribing' | 'sending' | 'sent' | 'confirmed' | 'error';
  readonly lead: string;
  readonly detail: string;
  readonly chatId?: string | undefined;
  readonly colorSlot?: number | undefined;
  readonly autoDismissMs: number | null;
  readonly dismissesBanner: boolean;
}

function directiveSignature(member: Member): string {
  const directive = member.chat.directive;
  if (directive === undefined) return '';
  return `${directive.id}:${directive.state}:${directive.reply ?? ''}`;
}

function IslandToneIcon({
  tone,
}: {
  readonly tone: ActiveIslandToast['tone'];
}): ReactElement {
  if (tone === 'confirmed') return <CheckCircleIcon />;
  if (tone === 'listening') return <span className="steer-island-live-dot" />;
  return <MicIcon />;
}

function DismissIcon(): ReactElement {
  return (
    <svg
      className="ui-icon"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </svg>
  );
}

function formatToastAgentName(label: string | undefined): string {
  const trimmed = (label ?? '').trim();
  if (trimmed === '' || trimmed === 'Main') return 'Main agent';
  return trimmed;
}

function resolveIslandToast(
  banner: VoiceActivityBanner | null,
  bannerAt: number,
  ack: AckToastState | null,
): ActiveIslandToast | null {
  if (banner?.phase === 'listening') {
    return {
      key: `listening:${banner.spoken}`,
      tone: 'listening',
      lead: 'Listening',
      detail:
        banner.spoken === ''
          ? 'Speak a direction for your agents…'
          : `“${banner.spoken}”`,
      autoDismissMs: null,
      dismissesBanner: true,
    };
  }
  if (banner?.phase === 'transcribing') {
    return {
      key: `transcribing:${banner.spoken}`,
      tone: 'transcribing',
      lead: 'Transcribing',
      detail: banner.spoken === '' ? 'Converting voice…' : `“${banner.spoken}”`,
      autoDismissMs: null,
      dismissesBanner: true,
    };
  }
  if (banner?.phase === 'sending') {
    return {
      key: `sending:${banner.targetLabel ?? ''}:${banner.spoken}`,
      tone: 'sending',
      lead: `Steering ${formatToastAgentName(banner.targetLabel)}`,
      detail: `“${banner.spoken}”`,
      autoDismissMs: null,
      dismissesBanner: true,
    };
  }
  if (ack !== null && (banner === null || ack.at >= bannerAt)) {
    return {
      key: ack.key,
      tone: 'confirmed',
      lead: ack.label,
      detail: ack.message,
      chatId: ack.chatId,
      colorSlot: ack.colorSlot,
      autoDismissMs: toastDurationMs,
      dismissesBanner: false,
    };
  }
  if (banner?.phase === 'sent') {
    return {
      key: `sent:${String(bannerAt)}:${banner.spoken}`,
      tone: 'sent',
      lead: `Sent to ${formatToastAgentName(banner.targetLabel)}`,
      detail: `“${banner.spoken}”`,
      autoDismissMs: toastDurationMs,
      dismissesBanner: true,
    };
  }
  if (banner?.phase === 'error') {
    return {
      key: `error:${String(bannerAt)}:${banner.detail ?? ''}`,
      tone: 'error',
      lead: 'Steering error',
      detail: banner.detail ?? 'Could not send direction.',
      autoDismissMs: errorToastDurationMs,
      dismissesBanner: true,
    };
  }
  return null;
}

export function SteerIslandToast({
  banner,
  agents,
  onDismissBanner,
  onInspect,
  onPulseAgent,
}: {
  readonly banner: VoiceActivityBanner | null;
  readonly agents: readonly Member[];
  readonly onDismissBanner: () => void;
  readonly onInspect?: ((chatId: string) => void) | undefined;
  readonly onPulseAgent?: ((chatId: string) => void) | undefined;
}): ReactElement {
  const popoverId = useId();
  const popoverRef = useRef<HTMLDivElement>(null);
  const seenRef = useRef<Map<string, string> | null>(null);
  const priorFocusRef = useRef<HTMLElement | null>(null);
  const lastBannerRef = useRef<VoiceActivityBanner | null>(null);
  const lastAnnouncedRef = useRef('');
  const [bannerAt, setBannerAt] = useState(0);
  const [ackToast, setAckToast] = useState<AckToastState | null>(null);
  const [paused, setPaused] = useState(false);
  const [liveFallback, setLiveFallback] = useState('');

  const onPulseRef = useRef(onPulseAgent);
  onPulseRef.current = onPulseAgent;

  // Stamp banner changes and chime once when a steer finishes sending.
  useEffect(() => {
    if (banner === lastBannerRef.current) return;
    const prev = lastBannerRef.current;
    lastBannerRef.current = banner;
    if (banner !== null) {
      setBannerAt(Date.now());
      if (banner.phase === 'sent' && prev?.phase !== 'sent') {
        playSteerChime('send');
      }
    }
  }, [banner]);

  // Detect live agent directive confirmations (skipping pre-existing history).
  useEffect(() => {
    const numbered = numberFamilyAgents(agents);
    if (seenRef.current === null) {
      const initial = new Map<string, string>();
      for (const item of numbered) {
        initial.set(item.member.chat.id, directiveSignature(item.member));
      }
      seenRef.current = initial;
      return;
    }

    const seen = seenRef.current;
    const newlyConfirmed: NumberedAgent[] = [];
    for (const item of numbered) {
      const sig = directiveSignature(item.member);
      const prevSig = seen.get(item.member.chat.id);
      if (prevSig === sig) continue;
      seen.set(item.member.chat.id, sig);
      const state = item.member.chat.directive?.state;
      if (state === 'delivered' || state === 'acknowledged') {
        newlyConfirmed.push(item);
      }
    }

    if (newlyConfirmed.length === 0) return;

    const subConfirmed = newlyConfirmed.filter((item) => item.index > 0);
    const displayPool = subConfirmed.length > 0 ? subConfirmed : newlyConfirmed;
    const latest = [...displayPool].sort(
      (a, b) =>
        (b.member.chat.directive?.updatedAt ?? 0) -
        (a.member.chat.directive?.updatedAt ?? 0),
    )[0];
    if (latest?.member.chat.directive === undefined) return;

    for (const item of displayPool) {
      onPulseRef.current?.(item.member.chat.id);
    }
    playSteerChime('confirm');

    const now = Date.now();
    const directive = latest.member.chat.directive;
    const reply = (directive.reply ?? directive.instruction).trim();
    const directiveId = directive.id;
    const agentName = formatToastAgentName(latest.shortLabel);
    const confirmedLead =
      directive.state === 'acknowledged'
        ? `Steered ${agentName}`
        : `${agentName} received`;

    setAckToast((previous) => {
      const withinBurst =
        previous !== null && now - previous.at < burstWindowMs;
      const nextCount = withinBurst
        ? previous.count + displayPool.length
        : displayPool.length;
      if (nextCount > 1) {
        return {
          key: `ack-burst:${directiveId}:${String(now)}`,
          label: `${String(nextCount)} agents steered`,
          message: `${agentName}: ${reply}`,
          chatId: latest.member.chat.id,
          colorSlot: agentColorSlot(latest.index),
          at: now,
          count: nextCount,
        };
      }
      return {
        key: `ack:${latest.member.chat.id}:${directiveId}:${String(now)}`,
        label: confirmedLead,
        message: reply,
        chatId: latest.member.chat.id,
        colorSlot: agentColorSlot(latest.index),
        at: now,
        count: 1,
      };
    });
  }, [agents]);

  const toast = resolveIslandToast(banner, bannerAt, ackToast);
  const modalOpen =
    typeof document !== 'undefined' &&
    document.querySelector('dialog[open]') !== null;
  const visibleToast = modalOpen ? null : toast;

  function dismissCurrent(restoreFocus: boolean): void {
    const el = popoverRef.current;
    const hadFocus =
      restoreFocus &&
      el !== null &&
      typeof document !== 'undefined' &&
      el.contains(document.activeElement);
    if (visibleToast?.dismissesBanner === true) {
      onDismissBanner();
    } else {
      setAckToast(null);
    }
    setPaused(false);
    if (hadFocus && priorFocusRef.current?.isConnected === true) {
      priorFocusRef.current.focus();
    }
  }

  // Sync top-layer manual popover open state without stealing focus.
  useEffect(() => {
    const el = popoverRef.current;
    if (el === null || typeof el.showPopover !== 'function') return;
    if (visibleToast !== null) {
      if (!el.matches(':popover-open')) {
        try {
          el.showPopover();
        } catch {
          // Ignore if detached or unsupported in test DOM.
        }
      }
    } else if (el.matches(':popover-open')) {
      try {
        el.hidePopover();
      } catch {
        // Ignore if already closed.
      }
    }
  }, [visibleToast]);

  // Announce visible toast text (without control names) to assistive tech.
  useEffect(() => {
    if (visibleToast === null) return;
    if (visibleToast.tone === 'listening') return;
    const text = `${visibleToast.lead}: ${visibleToast.detail}`;
    if (lastAnnouncedRef.current === visibleToast.key) return;
    lastAnnouncedRef.current = visibleToast.key;
    if (!announceWithAriaNotify(text)) {
      setLiveFallback(text);
    }
  }, [visibleToast]);

  // Auto-dismiss transient toasts while respecting hover and keyboard focus.
  useEffect(() => {
    if (visibleToast?.autoDismissMs == null || paused) return undefined;
    const timer = window.setTimeout(() => {
      if (visibleToast.dismissesBanner) {
        onDismissBanner();
      } else {
        setAckToast(null);
      }
    }, visibleToast.autoDismissMs);
    return () => {
      window.clearTimeout(timer);
    };
  }, [visibleToast, paused, onDismissBanner]);

  const canInspect =
    visibleToast?.chatId !== undefined && onInspect !== undefined;

  return (
    <div
      className="steer-island-region"
      role="region"
      aria-label="Steering notifications"
    >
      <div className="visually-hidden" aria-live="polite" aria-atomic="true">
        {liveFallback}
      </div>
      <div
        ref={popoverRef}
        id={popoverId}
        popover="manual"
        className="steer-island"
        data-open={visibleToast !== null ? '' : undefined}
        data-tone={visibleToast?.tone}
        data-agent-color={
          visibleToast?.colorSlot === undefined
            ? undefined
            : String(visibleToast.colorSlot)
        }
        onPointerEnter={() => {
          setPaused(true);
        }}
        onPointerLeave={() => {
          setPaused(false);
        }}
        onFocus={(event) => {
          if (
            event.relatedTarget instanceof HTMLElement &&
            popoverRef.current?.contains(event.relatedTarget) === false
          ) {
            priorFocusRef.current = event.relatedTarget;
          }
          setPaused(true);
        }}
        onBlur={(event) => {
          if (
            event.relatedTarget instanceof Node &&
            popoverRef.current?.contains(event.relatedTarget) === true
          ) {
            return;
          }
          setPaused(false);
        }}
      >
        {visibleToast === null ? null : (
          <>
            <span className="steer-island-icon" aria-hidden="true">
              <IslandToneIcon tone={visibleToast.tone} />
            </span>
            {canInspect ? (
              <button
                type="button"
                className="steer-island-body steer-island-jump"
                onClick={() => {
                  if (visibleToast.chatId !== undefined) {
                    onInspect(visibleToast.chatId);
                  }
                }}
              >
                <strong className="steer-island-lead">
                  {visibleToast.lead}
                </strong>
                <span className="steer-island-detail">
                  {visibleToast.detail}
                </span>
              </button>
            ) : (
              <span className="steer-island-body">
                <strong className="steer-island-lead">
                  {visibleToast.lead}
                </strong>
                <span className="steer-island-detail">
                  {visibleToast.detail}
                </span>
              </span>
            )}
            <button
              type="button"
              className="steer-island-close"
              popoverTarget={popoverId}
              popoverTargetAction="hide"
              aria-label="Dismiss notification"
              onClick={() => {
                dismissCurrent(true);
              }}
            >
              <DismissIcon />
            </button>
          </>
        )}
      </div>
    </div>
  );
}

function SecurityCamTile({
  item,
  latest,
  pulsed,
  onInspect,
}: {
  readonly item: NumberedAgent;
  readonly latest: HistoryEntry | null;
  readonly pulsed: boolean;
  readonly onInspect: () => void;
}): ReactElement {
  const { member, shortLabel } = item;
  const { chat, status, agent } = member;
  const colorSlot = String(agentColorSlot(item.index));
  return (
    <button
      type="button"
      className="cam-tile"
      data-status={status}
      data-pulse={pulsed ? '' : undefined}
      onClick={onInspect}
    >
      <span className="cam-stage">
        <Screenshot
          entry={latest}
          alt={`${shortLabel}: ${chat.task}`}
          empty={status === 'live' ? 'Starting…' : 'No capture yet'}
          agent={agent}
        />
        <span className="cam-hud-top">
          <span className="cam-id" data-agent-color={colorSlot}>
            {isMainAgent(member) ? <CrownIcon /> : null}
            <span
              className="cam-live-dot"
              data-status={status}
              aria-hidden="true"
            />
            {shortLabel}
          </span>
        </span>
      </span>
      <span className="cam-caption">{chat.task}</span>
    </button>
  );
}

interface CamGridDimensions {
  readonly cols: number;
  readonly rows: number;
}

interface CamWallStyle extends CSSProperties {
  readonly '--cam-cols': number;
  readonly '--cam-rows': number;
}

function camGridDimensions(count: number): CamGridDimensions {
  if (count <= 2) return { cols: 2, rows: 1 };
  if (count <= 4) return { cols: 2, rows: 2 };
  if (count <= 6) return { cols: 3, rows: 2 };
  if (count <= 9) return { cols: 3, rows: 3 };
  if (count <= 12) return { cols: 4, rows: 3 };
  if (count <= 16) return { cols: 4, rows: 4 };
  const cols = Math.ceil(Math.sqrt(count));
  return { cols, rows: Math.ceil(count / cols) };
}

export function SecurityCamGrid({
  agents,
  latestOf,
  pulsedChats,
  onInspect,
}: {
  readonly agents: readonly Member[];
  readonly latestOf: (agent: Member) => HistoryEntry | null;
  readonly pulsedChats?: ReadonlySet<string> | undefined;
  readonly onInspect: (chatId: string) => void;
}): ReactElement {
  const numbered = numberFamilyAgents(agents);
  const { cols, rows } = camGridDimensions(numbered.length);
  const wallStyle: CamWallStyle = {
    '--cam-cols': cols,
    '--cam-rows': rows,
  };
  return (
    <div
      className="cam-wall"
      data-cols={String(cols)}
      data-rows={String(rows)}
      style={wallStyle}
      role="list"
      aria-label="Live agent security cams"
    >
      {numbered.map((item) => (
        <div key={item.member.chat.id} role="listitem" className="cam-cell">
          <SecurityCamTile
            item={item}
            latest={latestOf(item.member)}
            pulsed={pulsedChats?.has(item.member.chat.id) === true}
            onInspect={() => {
              onInspect(item.member.chat.id);
            }}
          />
        </div>
      ))}
    </div>
  );
}
