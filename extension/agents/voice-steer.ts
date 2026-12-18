import {
  monitorTranscribePath,
  monitorTranscribeResultSchema,
} from '../../src/monitor/index.ts';
import { isMainAgent, type Member } from './team.ts';

export type SteerTarget =
  | { readonly kind: 'main' }
  | { readonly kind: 'all' }
  | { readonly kind: 'agent'; readonly chatId: string };

export interface NumberedAgent {
  readonly member: Member;
  /** 0 for Main agent, 1..N for sub-agents. */
  readonly index: number;
  readonly shortLabel: string;
}

function compareIds(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function compareSubAgents(a: Member, b: Member): number {
  return (
    a.chat.firstAt - b.chat.firstAt ||
    a.chat.createdRevision - b.chat.createdRevision ||
    compareIds(a.chat.id, b.chat.id)
  );
}

export function numberFamilyAgents(
  agents: readonly Member[],
): readonly NumberedAgent[] {
  const mains: Member[] = [];
  const subs: Member[] = [];
  for (const member of agents) {
    if (isMainAgent(member)) mains.push(member);
    else subs.push(member);
  }
  subs.sort(compareSubAgents);
  const result: NumberedAgent[] = mains.map((member) => ({
    member,
    index: 0,
    shortLabel: 'Main',
  }));
  let subIndex = 0;
  for (const member of subs) {
    subIndex += 1;
    result.push({
      member,
      index: subIndex,
      shortLabel: `Agent ${String(subIndex)}`,
    });
  }
  return result;
}

const numberWords: Readonly<Record<string, number>> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
  twenty: 20,
};

const numberTokenPattern =
  '(?:\\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)';

const leadingAtMainPattern = /^@main(?:[\s-]+agent)?\b[\s,:;-]*(.*)$/iu;
const anyAtMainPattern = /(?<!\w)@main(?:[\s-]+agent)?\b/iu;

const leadingAtAllPattern = /^@(?:all|everyone)\b[\s,:;-]*(.*)$/iu;
const anyAtAllPattern = /(?<!\w)@(?:all|everyone)\b/iu;

const atAgentTokenBody = `@agent(?:(?:\\s*[-#]\\s*|\\s+)(${numberTokenPattern})|(\\d+))\\b`;
const leadingAtAgentPattern = new RegExp(
  `^${atAgentTokenBody}[\\s,:;-]*(.*)$`,
  'iu',
);
const anyAtAgentPattern = new RegExp(`(?<!\\w)${atAgentTokenBody}`, 'giu');

const leadingWrapperPattern =
  '(?:(?:(?:can|could|would)\\s+(?:you|we)\\s+)?(?:please\\s+)?(?:tell|ask|have|get|redirect|steer|send|make|let)\\s+)?';

const leadingMainPattern = new RegExp(
  `^${leadingWrapperPattern}(?:the\\s+)?main(?:\\s+agent|\\s+thread)(?:\\b[\\s,:;-]*(.*))$`,
  'iu',
);
const leadingBareMainPattern =
  /^(?:(?:(?:can|could|would)\s+(?:you|we)\s+)?(?:please\s+)?(?:tell|ask|have|get|let)\s+(?:the\s+)?main\b|main\s*[,:;-])\s*(.*)$/iu;
const midSentenceMainPattern = /\b(?:the\s+)?main\s+(?:agent|thread)\b/iu;

const multiAgentGroupPattern = new RegExp(
  `\\b(?:(?:half|some|most|few|several|couple|other|remaining|rest\\s+of|one|two|three|four|five|six|seven|eight|nine|ten|\\d+)\\s+(?:of\\s+)?(?:all\\s+)?(?:the\\s+)?(?:sub[-\\s]?agents|agents|workers)|(?:sub[-\\s]?agents|agents|workers)\\s+#?${numberTokenPattern}\\s*(?:,|and|&|to|through|-)\\s*#?${numberTokenPattern})\\b`,
  'iu',
);

const leadingAllPattern = new RegExp(
  `^${leadingWrapperPattern}(?:everyone|everybody|all\\s+(?:the\\s+)?(?:sub[-\\s]?agents|agents|workers))\\b[\\s,:;-]*(.*)$`,
  'iu',
);
const midSentenceAllPattern =
  /\b(?:everyone|everybody|all\s+(?:the\s+)?(?:sub[-\s]?agents|agents|workers))\b/iu;

const leadingSingleAgentPattern = new RegExp(
  `^${leadingWrapperPattern}(?:sub[-\\s]?agent|agent|worker)\\s+#?(${numberTokenPattern})\\b[\\s,:;-]*(.*)$`,
  'iu',
);
const anySingleAgentPattern = new RegExp(
  `\\b(?:sub[-\\s]?agent|agent|worker)\\s+#?(${numberTokenPattern})\\b`,
  'giu',
);

function parseSpokenIndex(token: string): number | null {
  const lower = token.toLowerCase();
  if (/^\d+$/u.test(lower)) {
    const num = Number(lower);
    return Number.isInteger(num) && num >= 1 ? num : null;
  }
  return numberWords[lower] ?? null;
}

function cleanInstruction(raw: string): string {
  const trimmed = raw
    .replace(/^[\s,:;-]+/u, '')
    .replace(/^(?:to|that|please)\s+/iu, '')
    .trim();
  if (trimmed === '') return '';
  return `${trimmed.slice(0, 1).toUpperCase()}${trimmed.slice(1)}`;
}

function matchAtMain(
  withoutFillers: string,
  trimmed: string,
): ParsedVoiceSteering | null {
  const leading = leadingAtMainPattern.exec(withoutFillers);
  if (leading !== null) {
    const rest = cleanInstruction(leading[1] ?? '');
    return {
      target: { kind: 'main' },
      targetLabel: 'Main (fan-out)',
      instruction: rest === '' ? trimmed : rest,
      matchedByVoice: true,
    };
  }
  if (anyAtMainPattern.test(withoutFillers)) {
    return {
      target: { kind: 'main' },
      targetLabel: 'Main (fan-out)',
      instruction: trimmed,
      matchedByVoice: true,
    };
  }
  return null;
}

function matchAtAll(
  withoutFillers: string,
  trimmed: string,
): ParsedVoiceSteering | null {
  const leading = leadingAtAllPattern.exec(withoutFillers);
  if (leading !== null) {
    const rest = cleanInstruction(leading[1] ?? '');
    return {
      target: { kind: 'all' },
      targetLabel: 'All agents',
      instruction: rest === '' ? trimmed : rest,
      matchedByVoice: true,
    };
  }
  if (anyAtAllPattern.test(withoutFillers)) {
    return {
      target: { kind: 'all' },
      targetLabel: 'All agents',
      instruction: trimmed,
      matchedByVoice: true,
    };
  }
  return null;
}

function matchAtAgent(
  withoutFillers: string,
  trimmed: string,
  numbered: readonly NumberedAgent[],
): ParsedVoiceSteering | null {
  const distinctIndices = new Set<number>();
  for (const match of withoutFillers.matchAll(anyAtAgentPattern)) {
    const idx = parseSpokenIndex(match[1] ?? match[2] ?? '');
    if (idx !== null) distinctIndices.add(idx);
  }
  if (distinctIndices.size > 1) {
    return {
      target: { kind: 'main' },
      targetLabel: 'Main (fan-out)',
      instruction: trimmed,
      matchedByVoice: true,
    };
  }
  const [mentionedNum] = distinctIndices;
  if (mentionedNum === undefined) return null;
  const found = numbered.find((item) => item.index === mentionedNum);
  if (found === undefined) return null;
  const leading = leadingAtAgentPattern.exec(withoutFillers);
  if (leading !== null) {
    const rest = cleanInstruction(leading[3] ?? '');
    return {
      target: { kind: 'agent', chatId: found.member.chat.id },
      targetLabel: found.shortLabel,
      instruction: rest === '' ? trimmed : rest,
      matchedByVoice: true,
    };
  }
  return {
    target: { kind: 'agent', chatId: found.member.chat.id },
    targetLabel: found.shortLabel,
    instruction: trimmed,
    matchedByVoice: true,
  };
}

function matchAtMention(
  withoutFillers: string,
  trimmed: string,
  numbered: readonly NumberedAgent[],
): ParsedVoiceSteering | null {
  if (!trimmed.includes('@')) return null;
  return (
    matchAtMain(withoutFillers, trimmed) ??
    matchAtAll(withoutFillers, trimmed) ??
    matchAtAgent(withoutFillers, trimmed, numbered)
  );
}

function matchMainSteering(
  withoutFillers: string,
  trimmed: string,
): ParsedVoiceSteering | null {
  const leading =
    leadingMainPattern.exec(withoutFillers) ??
    leadingBareMainPattern.exec(withoutFillers);
  if (leading !== null) {
    const rest = cleanInstruction(leading[1] ?? '');
    if (rest !== '') {
      return {
        target: { kind: 'main' },
        targetLabel: 'Main (fan-out)',
        instruction: rest,
        matchedByVoice: true,
      };
    }
  }
  if (midSentenceMainPattern.test(withoutFillers)) {
    return {
      target: { kind: 'main' },
      targetLabel: 'Main (fan-out)',
      instruction: trimmed,
      matchedByVoice: true,
    };
  }
  return null;
}

function matchSingleAgentSteering(
  withoutFillers: string,
  trimmed: string,
  numbered: readonly NumberedAgent[],
): ParsedVoiceSteering | null {
  const distinctIndices = new Set<number>();
  for (const match of withoutFillers.matchAll(anySingleAgentPattern)) {
    const idx = parseSpokenIndex(match[1] ?? '');
    if (idx !== null) distinctIndices.add(idx);
  }
  if (distinctIndices.size > 1) {
    return {
      target: { kind: 'main' },
      targetLabel: 'Main (fan-out)',
      instruction: trimmed,
      matchedByVoice: true,
    };
  }
  const [spokenNum] = distinctIndices;
  if (spokenNum === undefined) return null;
  const found = numbered.find((item) => item.index === spokenNum);
  if (found === undefined) return null;
  const leading = leadingSingleAgentPattern.exec(withoutFillers);
  if (leading !== null) {
    const rest = cleanInstruction(leading[2] ?? '');
    if (rest === '') return null;
    return {
      target: { kind: 'agent', chatId: found.member.chat.id },
      targetLabel: found.shortLabel,
      instruction: rest,
      matchedByVoice: true,
    };
  }
  const remainder = withoutFillers
    .replace(anySingleAgentPattern, '')
    .replace(/^[\s,:;.-]+|[\s,:;.-]+$/gu, '');
  if (remainder === '') return null;
  return {
    target: { kind: 'agent', chatId: found.member.chat.id },
    targetLabel: found.shortLabel,
    instruction: trimmed,
    matchedByVoice: true,
  };
}

export interface ParsedVoiceSteering {
  readonly target: SteerTarget;
  readonly targetLabel: string;
  readonly instruction: string;
  readonly matchedByVoice: boolean;
}

/**
 * Parse a spoken or typed steering command like:
 * - "Wait, tell Agent 2 to stop researching pharma and stay on job apps"
 * - "Can we have Agent 8 go play today's wiki race, actually?"
 * - "Everyone focus on remote fintech roles"
 * - "Main agent, redirect the team to check Series A startups"
 * - "Can we get half the agents to focus on car detailing?"
 * Falls back to `defaultTarget` when no explicit target is spoken.
 */
export function parseVoiceSteering(
  rawTranscript: string,
  numbered: readonly NumberedAgent[],
  defaultTarget: SteerTarget,
): ParsedVoiceSteering {
  const trimmed = rawTranscript.trim();
  const leadPrefix =
    /^(?:(?:hey|ok|okay|wait|hold on|yo|please|um|uh)[,\s]+)*/iu;
  const withoutFillers = trimmed.replace(leadPrefix, '');

  // 0. Explicit @mentions take highest priority when typed or inserted
  const atMentionHit = matchAtMention(withoutFillers, trimmed, numbered);
  if (atMentionHit !== null) return atMentionHit;

  // 1. Explicit "main agent" address (takes precedence even if an agent number appears later)
  const mainHit = matchMainSteering(withoutFillers, trimmed);
  if (mainHit !== null) return mainHit;

  // 2. Partial-group or multi-agent fan-out requests (e.g. "half the agents", "agents 1 and 2")
  if (multiAgentGroupPattern.test(withoutFillers)) {
    return {
      target: { kind: 'main' },
      targetLabel: 'Main (fan-out)',
      instruction: trimmed,
      matchedByVoice: true,
    };
  }

  // 3. Explicit "everyone / all agents" broadcast match
  const allMatch = leadingAllPattern.exec(withoutFillers);
  if (allMatch !== null) {
    const rest = cleanInstruction(allMatch[1] ?? '');
    if (rest !== '') {
      return {
        target: { kind: 'all' },
        targetLabel: 'All agents',
        instruction: rest,
        matchedByVoice: true,
      };
    }
  }
  if (midSentenceAllPattern.test(withoutFillers)) {
    return {
      target: { kind: 'all' },
      targetLabel: 'All agents',
      instruction: trimmed,
      matchedByVoice: true,
    };
  }

  // 4. Single specific "agent <number|word>" anywhere in the sentence
  const agentHit = matchSingleAgentSteering(withoutFillers, trimmed, numbered);
  if (agentHit !== null) return agentHit;

  let label = 'Main (fan-out)';
  if (defaultTarget.kind === 'all') label = 'All agents';
  else if (defaultTarget.kind === 'agent') {
    label =
      numbered.find((item) => item.member.chat.id === defaultTarget.chatId)
        ?.shortLabel ?? 'Selected agent';
  }
  return {
    target: defaultTarget,
    targetLabel: label,
    instruction: trimmed,
    matchedByVoice: false,
  };
}

export function resolveSteerTargets(
  target: SteerTarget,
  numbered: readonly NumberedAgent[],
): readonly NumberedAgent[] {
  if (target.kind === 'all') return numbered;
  if (target.kind === 'main') {
    const main = numbered.find((item) => item.index === 0) ?? numbered[0];
    return main === undefined ? [] : [main];
  }
  const exact = numbered.find((item) => item.member.chat.id === target.chatId);
  return exact === undefined ? [] : [exact];
}

export function supportsCloudflareStt(): boolean {
  if (typeof document === 'undefined') return false;
  const meta = document.querySelector('meta[name="ventrilo-stt"]');
  return meta?.getAttribute('content') === 'workers-ai';
}

interface SpeechRecognitionAlternativeLike {
  readonly transcript: string;
}
interface SpeechRecognitionResultLike {
  readonly isFinal: boolean;
  readonly length: number;
  readonly [index: number]: SpeechRecognitionAlternativeLike | undefined;
}
interface SpeechRecognitionEventLike {
  readonly results: {
    readonly length: number;
    readonly [index: number]: SpeechRecognitionResultLike | undefined;
  };
}
interface SpeechRecognitionErrorEventLike {
  readonly error: string;
}
interface SpeechRecognitionInstance {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
type SpeechRecognitionCtor = new () => SpeechRecognitionInstance;

declare global {
  interface Window {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  }
}

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const candidate = window.SpeechRecognition ?? window.webkitSpeechRecognition;
  return typeof candidate === 'function' ? candidate : null;
}

export function supportsWebSpeech(): boolean {
  return getSpeechRecognitionCtor() !== null;
}

export function supportsMediaRecording(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    'mediaDevices' in navigator &&
    typeof navigator.mediaDevices.getUserMedia === 'function' &&
    typeof MediaRecorder !== 'undefined'
  );
}

export interface WebSpeechSession {
  readonly stop: () => void;
  readonly abort: () => void;
}

export function startWebSpeech(callbacks: {
  readonly onTranscript: (text: string, isFinal: boolean) => void;
  readonly onError: (code: string) => void;
  readonly onEnd: () => void;
}): WebSpeechSession | null {
  const Ctor = getSpeechRecognitionCtor();
  if (Ctor === null) return null;
  const recognition = new Ctor();
  recognition.continuous = true;
  recognition.interimResults = true;
  recognition.lang = 'en-US';
  recognition.onresult = (event) => {
    let full = '';
    let allFinal = true;
    for (const result of Array.from(event.results)) {
      if (result === undefined) continue;
      if (!result.isFinal) allFinal = false;
      const alt = result[0];
      if (alt !== undefined) full += alt.transcript;
    }
    callbacks.onTranscript(full.trim(), allFinal);
  };
  recognition.onerror = (event) => {
    callbacks.onError(event.error);
  };
  recognition.onend = () => {
    callbacks.onEnd();
  };
  try {
    recognition.start();
  } catch {
    return null;
  }
  return {
    stop: () => {
      try {
        recognition.stop();
      } catch {
        /* ignore stop race */
      }
    },
    abort: () => {
      try {
        recognition.abort();
      } catch {
        /* ignore abort race */
      }
    },
  };
}

export interface MediaCaptureSession {
  readonly stop: () => Promise<Blob>;
  readonly cancel: () => void;
}

function preferredAudioMime(): string | undefined {
  if (typeof MediaRecorder === 'undefined') return undefined;
  for (const candidate of [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/mp4',
  ]) {
    if (MediaRecorder.isTypeSupported(candidate)) return candidate;
  }
  return undefined;
}

const maxCaptureDurationMs = 60_000;
const maxCaptureBytes = 3_800_000;

export async function startMediaCapture(
  onLimitReached?: () => void,
): Promise<MediaCaptureSession> {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  const stopTracks = (): void => {
    for (const track of stream.getTracks()) track.stop();
  };
  const mimeType = preferredAudioMime();
  let recorder: MediaRecorder;
  try {
    recorder =
      mimeType === undefined
        ? new MediaRecorder(stream)
        : new MediaRecorder(stream, { mimeType });
  } catch (cause) {
    stopTracks();
    throw cause;
  }
  const chunks: Blob[] = [];
  let recordedBytes = 0;
  let limitTriggered = false;
  const triggerLimit = (): void => {
    if (limitTriggered) return;
    limitTriggered = true;
    onLimitReached?.();
  };
  const maxTimer = window.setTimeout(triggerLimit, maxCaptureDurationMs);
  const clearTimer = (): void => {
    window.clearTimeout(maxTimer);
  };
  recorder.ondataavailable = (event) => {
    if (event.data.size === 0) return;
    if (recordedBytes + event.data.size > maxCaptureBytes) {
      triggerLimit();
      return;
    }
    recordedBytes += event.data.size;
    chunks.push(event.data);
  };
  try {
    recorder.start(250);
  } catch (cause) {
    clearTimer();
    stopTracks();
    throw cause;
  }
  return {
    stop: () =>
      new Promise<Blob>((resolve, reject) => {
        clearTimer();
        if (recorder.state === 'inactive') {
          stopTracks();
          resolve(new Blob(chunks, { type: mimeType ?? 'audio/webm' }));
          return;
        }
        recorder.onstop = () => {
          stopTracks();
          resolve(new Blob(chunks, { type: mimeType ?? 'audio/webm' }));
        };
        recorder.onerror = () => {
          stopTracks();
          reject(new Error('Audio recording failed.'));
        };
        recorder.stop();
      }),
    cancel: () => {
      clearTimer();
      try {
        if (recorder.state !== 'inactive') recorder.stop();
      } catch {
        /* ignore cancel race */
      }
      stopTracks();
    },
  };
}

export async function transcribeAudioBlob(blob: Blob): Promise<{
  readonly text: string;
  readonly provider: 'cloudflare-whisper';
}> {
  const response = await fetch(monitorTranscribePath, {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'Content-Type': blob.type || 'audio/webm',
    },
    body: blob,
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(
      detail.trim() === ''
        ? `Transcription failed (HTTP ${String(response.status)}).`
        : detail,
    );
  }
  const value: unknown = await response.json();
  return monitorTranscribeResultSchema.parse(value);
}
