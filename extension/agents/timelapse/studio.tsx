// Streamlined single-column Timelapse Studio for Ventrilo Monitor:
// Live 60fps WYSIWYG preview stage, quiet value chips with native popovers,
// native range scrubber, collapsible vertical step-trim list, and direct
// inline MP4 / GIF local export. 0 bytes uploaded.
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type ReactElement,
  type SetStateAction,
} from 'react';
import type { HistoryEntry } from '../../../src/monitor/index.ts';
import { BackIcon, PauseIcon, PlayIcon } from '../icons.tsx';
import { imageCacheGeneration } from '../images.ts';
import { stepsOf } from '../player.ts';
import type { MonitorSurface } from '../surface.ts';
import type { Steps } from '../tape.tsx';
import { isMainAgent, type Member, type TaskAgents } from '../team.ts';
import { renderTimelapseFrame } from './canvas.ts';
import {
  DownloadSplitButton,
  QuietControlBar,
  StepStrip,
} from './controls.tsx';
import { exportTimelapse, type ExportProgress } from './exporter.ts';
import { useTimelapseVisuals } from './frames-loader.ts';
import {
  buildTimelapseAgents,
  buildTimelapseTimeline,
  exportFrameBudget,
  formatTimecode,
  ratioSpecs,
  sampleTimelapseFrame,
  type TimelapseExportFormat,
  type TimelapseLayoutMode,
  type TimelapseSettings,
} from './model.ts';

type ExportJobState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'running'; readonly progress: ExportProgress }
  | { readonly kind: 'cancelling'; readonly progress: ExportProgress };

interface ActiveExportJob {
  readonly id: number;
  readonly startGeneration: number;
  readonly controller: AbortController;
}

function toCancellingJob(prev: ExportJobState): ExportJobState {
  return prev.kind === 'running'
    ? {
        kind: 'cancelling',
        progress: {
          stage: 'Cancelling local export…',
          percent: prev.progress.percent,
        },
      }
    : prev;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

function partialHistoryNoteFor(
  steps: Steps,
  frameCount: number,
  hasSnapshot: boolean,
): string | null {
  if (!hasSnapshot && steps.loading) return 'Loading remaining steps…';
  if (steps.error !== null)
    return 'Partial history — earlier steps could not be loaded.';
  if (steps.truncated)
    return `Partial history — showing the most recent ${String(frameCount)} steps.`;
  return null;
}

function captureSnapshot(frames: readonly HistoryEntry[]): {
  readonly ids: readonly string[];
  readonly fallback: ReadonlyMap<string, HistoryEntry>;
} {
  return {
    ids: frames.map((entry) => entry.id),
    fallback: new Map(frames.map((entry) => [entry.id, entry])),
  };
}

function exportCompleteToast(
  filename: string,
  unavailableStepCount: number,
): string {
  if (unavailableStepCount === 0) return `Download started: ${filename}`;
  const noun = unavailableStepCount === 1 ? 'step' : 'steps';
  return `Download started: ${filename} (${String(unavailableStepCount)} ${noun} had unavailable screenshots)`;
}

export function TimelapseStudio({
  member,
  family,
  steps,
  settings,
  onSettingsChange,
  surface,
  visible,
  onClose,
  initialMode,
  viewedAgent,
}: {
  readonly member: Member;
  readonly family: TaskAgents | null;
  readonly steps: Steps;
  readonly settings: TimelapseSettings;
  readonly onSettingsChange: Dispatch<SetStateAction<TimelapseSettings>>;
  readonly surface: MonitorSurface;
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly initialMode?: TimelapseLayoutMode | undefined;
  readonly viewedAgent?: Member | undefined;
}): ReactElement {
  const hasMultiAgents = family !== null && family.agents.length > 1;
  const [layoutMode, setLayoutMode] = useState<TimelapseLayoutMode>(
    () => initialMode ?? (hasMultiAgents ? 'grid' : 'single'),
  );
  const effectiveMode: TimelapseLayoutMode = hasMultiAgents
    ? layoutMode
    : 'single';
  const targetAgent = viewedAgent ?? member;
  const allAgents = useMemo(
    () => buildTimelapseAgents(member, family?.agents ?? null),
    [member, family],
  );
  const subAgentIds = useMemo(
    () =>
      (family?.agents ?? [])
        .filter((agent) => !isMainAgent(agent))
        .map((agent) => agent.chat.id),
    [family],
  );
  const singleAgents = useMemo(() => {
    const existing = allAgents.find(
      (agent) => agent.id === targetAgent.chat.id,
    );
    return existing !== undefined
      ? [existing]
      : buildTimelapseAgents(targetAgent, null);
  }, [allAgents, targetAgent]);
  const modeAgents = effectiveMode === 'grid' ? allAgents : singleAgents;
  const modeTaskTitle =
    effectiveMode === 'single' ? targetAgent.chat.task : member.chat.task;
  const modeMainAgentName =
    effectiveMode === 'single' ? targetAgent.agent.name : member.agent.name;
  const modeMainId =
    effectiveMode === 'grid' ? member.chat.id : targetAgent.chat.id;
  // Freeze step membership once history settles so live agents do not shift
  // the user's trims mid-edit, while letting the live reel refresh metadata
  // (e.g. a running step finishing with final action/view data under its ID).
  const [snapshot, setSnapshot] = useState<{
    readonly ids: readonly string[];
    readonly fallback: ReadonlyMap<string, HistoryEntry>;
  } | null>(() => (steps.loading ? null : captureSnapshot(steps.frames)));
  const [playing, setPlaying] = useState(() => !prefersReducedMotion());
  const [elapsedSec, setElapsedSec] = useState(0);
  const [stepsOpen, setStepsOpen] = useState(false);
  const [exportJob, setExportJob] = useState<ExportJobState>({ kind: 'idle' });
  const [exportError, setExportError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const stepsDrawerId = useId();

  const headingRef = useRef<HTMLHeadingElement>(null);
  const downloadButtonRef = useRef<HTMLButtonElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const wasExportBusyRef = useRef(false);
  const activeJobRef = useRef<ActiveExportJob | null>(null);
  const nextJobIdRef = useRef(0);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const elapsedRef = useRef(0);

  useEffect(() => {
    if (snapshot === null && !steps.loading) {
      setSnapshot(captureSnapshot(steps.frames));
    }
  }, [snapshot, steps.loading, steps.frames]);

  const activeFrames = useMemo(() => {
    if (snapshot === null) return steps.frames;
    const liveById = new Map(steps.frames.map((entry) => [entry.id, entry]));
    const resolved: HistoryEntry[] = [];
    for (const id of snapshot.ids) {
      const entry = liveById.get(id) ?? snapshot.fallback.get(id);
      if (entry !== undefined) resolved.push(entry);
    }
    return resolved;
  }, [snapshot, steps.frames]);

  const newStepCount = useMemo(() => {
    if (snapshot === null) return 0;
    const known = new Set(snapshot.ids);
    let added = 0;
    for (const entry of steps.frames) {
      if (!known.has(entry.id)) added++;
    }
    return added;
  }, [snapshot, steps.frames]);

  const modeFrames = useMemo(
    () =>
      effectiveMode === 'grid' || !hasMultiAgents
        ? activeFrames
        : stepsOf(activeFrames, targetAgent.chat.id, subAgentIds),
    [
      effectiveMode,
      hasMultiAgents,
      activeFrames,
      targetAgent.chat.id,
      subAgentIds,
    ],
  );

  const timeline = useMemo(
    () => buildTimelapseTimeline(modeFrames, modeAgents, modeMainId, settings),
    [modeFrames, modeAgents, modeMainId, settings],
  );
  const includedEntries = useMemo(
    () => timeline.includedSteps.map((step) => step.entry),
    [timeline.includedSteps],
  );
  const mp4Budget = useMemo(
    () => exportFrameBudget(timeline, 'mp4'),
    [timeline],
  );
  const gifBudget = useMemo(
    () => exportFrameBudget(timeline, 'gif'),
    [timeline],
  );

  const sampledUi = useMemo(
    () =>
      sampleTimelapseFrame({
        timeline,
        ratio: settings.ratio,
        sizeOf: () => undefined,
        elapsedSec,
      }),
    [timeline, settings.ratio, elapsedSec],
  );

  const activeEntryId = sampledUi.displaySegment?.step.entry.id ?? null;
  const previousEntryId = sampledUi.previousStep?.entry.id ?? null;
  const gridVisualOptions = useMemo(
    () =>
      effectiveMode === 'grid'
        ? {
            layoutMode: 'grid' as const,
            timeline,
            elapsedSec,
            agents: allAgents,
          }
        : undefined,
    [effectiveMode, timeline, elapsedSec, allAgents],
  );
  const visualStore = useTimelapseVisuals(
    modeFrames,
    includedEntries,
    activeEntryId,
    previousEntryId,
    gridVisualOptions,
  );
  const exportBusy = exportJob.kind !== 'idle';
  const canDownload = surface.downloadFile !== undefined;
  const waitingInitialHistory = snapshot === null && steps.loading;
  const partialHistoryNote = partialHistoryNoteFor(
    steps,
    activeFrames.length,
    snapshot !== null,
  );
  const unavailableCount = visualStore.unavailable.unavailableIds.length;
  const allIncludedUnavailable =
    includedEntries.length > 0 && unavailableCount >= includedEntries.length;
  const [warmupTimedOut, setWarmupTimedOut] = useState(false);

  useEffect(() => {
    if (effectiveMode !== 'grid' || visualStore.gridWarmupReady) {
      setWarmupTimedOut(false);
      return undefined;
    }
    const timer = setTimeout(() => {
      setWarmupTimedOut(true);
    }, 3_000);
    return () => {
      clearTimeout(timer);
    };
  }, [effectiveMode, visualStore.gridWarmupReady]);

  const waitingForGridWarmup =
    effectiveMode === 'grid' &&
    !visualStore.gridWarmupReady &&
    !warmupTimedOut &&
    !allIncludedUnavailable &&
    includedEntries.length > 0;

  // Move focus into Studio on entry so keyboard users do not lose focus when
  // WatchView unmounts the invoking button.
  useLayoutEffect(() => {
    headingRef.current?.focus({ preventScroll: true });
  }, []);

  // Keep keyboard focus anchored when the Download button swaps with Cancel.
  useLayoutEffect(() => {
    const wasBusy = wasExportBusyRef.current;
    wasExportBusyRef.current = exportBusy;
    if (wasBusy === exportBusy || !visible) return;
    const active = document.activeElement;
    if (
      active === null ||
      active === document.body ||
      active === document.documentElement
    ) {
      const target = exportBusy
        ? cancelButtonRef.current
        : downloadButtonRef.current;
      target?.focus({ preventScroll: true });
    }
  }, [exportBusy, visible]);

  // Reconcile stored playhead when the clip duration shrinks (e.g. 12s -> 6s
  // while paused at 8s) so canvas, range slider, and timecode stay aligned.
  useEffect(() => {
    const maxSec = Math.max(0, timeline.totalDurationSec - 0.005);
    if (elapsedRef.current > maxSec) {
      const normalized =
        timeline.totalDurationSec > 0
          ? elapsedRef.current % timeline.totalDurationSec
          : 0;
      const clamped = Math.min(maxSec, normalized);
      elapsedRef.current = clamped;
      setElapsedSec(clamped);
    }
  }, [timeline.totalDurationSec]);

  // Abort any active export immediately if Settings clears local screenshots.
  useEffect(() => {
    const job = activeJobRef.current;
    if (
      job !== null &&
      job.startGeneration !== visualStore.cacheGeneration &&
      !job.controller.signal.aborted
    ) {
      job.controller.abort();
      setExportError(
        'Export cancelled because local screenshots were cleared.',
      );
      setExportJob(toCancellingJob);
    }
  }, [visualStore.cacheGeneration]);

  useEffect(() => {
    if (toast === null) return undefined;
    const timer = setTimeout(() => {
      setToast(null);
    }, 2_600);
    return () => {
      clearTimeout(timer);
    };
  }, [toast]);

  // Cancel any in-flight export if unmounted.
  useEffect(
    () => () => {
      activeJobRef.current?.controller.abort();
      activeJobRef.current = null;
    },
    [],
  );

  // Capture-phase Escape closes Studio without letting Monitor's window-level
  // Escape handler navigate back to All tasks, while yielding to open popovers
  // and staying inactive while WatchView is hidden behind Settings.
  useEffect(() => {
    if (!visible) return undefined;
    function onKeyDown(event: KeyboardEvent): void {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        document.querySelector('dialog[open], [popover]:popover-open') !== null
      ) {
        return;
      }
      event.preventDefault();
      if (!exportBusy) onClose();
    }
    document.addEventListener('keydown', onKeyDown, { capture: true });
    return () => {
      document.removeEventListener('keydown', onKeyDown, { capture: true });
    };
  }, [visible, exportBusy, onClose]);

  function switchLayoutMode(next: TimelapseLayoutMode): void {
    if (next === layoutMode) return;
    elapsedRef.current = 0;
    setElapsedSec(0);
    setLayoutMode(next);
  }

  function updateSettings(patch: Partial<TimelapseSettings>): void {
    onSettingsChange((prev) => ({ ...prev, ...patch }));
  }

  function togglePlaying(): void {
    setPlaying((value) => {
      if (value) setElapsedSec(elapsedRef.current);
      return !value;
    });
  }

  function seekTo(sec: number): void {
    const maxSec = Math.max(0, timeline.totalDurationSec - 0.005);
    const clamped = Math.max(0, Math.min(maxSec, sec));
    elapsedRef.current = clamped;
    setElapsedSec(clamped);
    setPlaying(false);
  }

  function toggleSkipStep(entryId: string): void {
    onSettingsChange((prev) => {
      const has = prev.skippedIds.includes(entryId);
      const next = has
        ? prev.skippedIds.filter((id) => id !== entryId)
        : [...prev.skippedIds, entryId];
      return { ...prev, skippedIds: next };
    });
  }

  function hideUnavailableSteps(): void {
    const unavailableIds = visualStore.unavailable.unavailableIds;
    if (unavailableIds.length === 0) return;
    onSettingsChange((prev) => {
      const merged = new Set(prev.skippedIds);
      for (const id of unavailableIds) merged.add(id);
      return { ...prev, skippedIds: [...merged] };
    });
  }

  // Render the WYSIWYG canvas continuously only while visible and playing;
  // when paused, draw once per playhead/visual/setting change to avoid idle CPU.
  const pausedElapsedSec = playing ? 0 : elapsedSec;
  useEffect(() => {
    if (!visible) return undefined;

    const previewSpec = ratioSpecs[settings.ratio];
    const previewScale = Math.min(
      1,
      (previewSpec.previewMaxWidth * 1.5) / Math.max(1, previewSpec.width),
    );
    const cw = Math.max(2, Math.round(previewSpec.width * previewScale));
    const ch = Math.max(2, Math.round(previewSpec.height * previewScale));

    function drawFrame(atSec: number): void {
      const canvas = canvasRef.current;
      if (canvas === null) return;
      if (canvas.width !== cw || canvas.height !== ch) {
        canvas.width = cw;
        canvas.height = ch;
      }
      const ctx = canvas.getContext('2d');
      if (ctx === null) return;
      renderTimelapseFrame({
        ctx,
        width: cw,
        height: ch,
        elapsedSec: atSec,
        timeline,
        settings,
        taskTitle: modeTaskTitle,
        mainAgentName: modeMainAgentName,
        agentCount: modeAgents.length,
        visuals: visualStore.visuals,
        layoutMode: effectiveMode,
        agents: modeAgents,
      });
    }

    if (!playing || waitingForGridWarmup) {
      drawFrame(waitingForGridWarmup ? elapsedRef.current : pausedElapsedSec);
      return undefined;
    }

    let raf = 0;
    let lastTs = 0;
    let uiSyncAcc = 0;

    function loop(ts: number): void {
      const dt =
        lastTs === 0
          ? 0.016
          : Math.min(0.05, Math.max(0.004, (ts - lastTs) / 1000));
      lastTs = ts;

      if (timeline.totalDurationSec > 0) {
        elapsedRef.current =
          (elapsedRef.current + dt) % timeline.totalDurationSec;
      }

      drawFrame(elapsedRef.current);

      uiSyncAcc += dt;
      if (uiSyncAcc >= 0.08) {
        uiSyncAcc = 0;
        setElapsedSec(elapsedRef.current);
      }
      raf = requestAnimationFrame(loop);
    }

    raf = requestAnimationFrame(loop);
    return () => {
      cancelAnimationFrame(raf);
    };
  }, [
    visible,
    playing,
    waitingForGridWarmup,
    pausedElapsedSec,
    timeline,
    settings,
    visualStore.visuals,
    modeTaskTitle,
    modeMainAgentName,
    effectiveMode,
    modeAgents,
  ]);

  function cancelExport(): void {
    const job = activeJobRef.current;
    if (job === null || job.controller.signal.aborted) return;
    job.controller.abort();
    setExportJob(toCancellingJob);
  }

  async function startLocalExport(
    format: TimelapseExportFormat,
  ): Promise<void> {
    const downloadFile = surface.downloadFile;
    if (
      activeJobRef.current !== null ||
      downloadFile === undefined ||
      waitingInitialHistory ||
      modeFrames.length === 0 ||
      allIncludedUnavailable
    ) {
      return;
    }
    const job: ActiveExportJob = {
      id: ++nextJobIdRef.current,
      startGeneration: imageCacheGeneration(),
      controller: new AbortController(),
    };
    activeJobRef.current = job;
    setExportError(null);
    setExportJob({
      kind: 'running',
      progress: { stage: 'Preparing local export…', percent: 2 },
    });

    const isCurrentJob = (): boolean => activeJobRef.current?.id === job.id;
    const isCurrentActive = (): boolean =>
      isCurrentJob() &&
      !job.controller.signal.aborted &&
      imageCacheGeneration() === job.startGeneration;

    try {
      const result = await exportTimelapse({
        format,
        timeline,
        settings,
        taskTitle: modeTaskTitle,
        mainAgentName: modeMainAgentName,
        agentCount: modeAgents.length,
        layoutMode: effectiveMode,
        agents: modeAgents,
        resolveVisual: visualStore.resolveExportVisual,
        signal: job.controller.signal,
        onProgress: (progress) => {
          if (isCurrentActive()) setExportJob({ kind: 'running', progress });
        },
      });
      if (!isCurrentActive()) return;
      const outcome = await downloadFile(result.blob, result.filename);
      if (outcome === 'started') {
        setExportError(null);
        setToast(
          exportCompleteToast(result.filename, result.unavailableStepCount),
        );
        return;
      }
      if (!isCurrentActive()) return;
      setExportError('Download was cancelled by the host.');
    } catch (cause: unknown) {
      if (isCurrentActive()) {
        setExportError(
          cause instanceof Error ? cause.message : 'Local export failed.',
        );
      }
    } finally {
      if (isCurrentJob()) {
        activeJobRef.current = null;
        setExportJob({ kind: 'idle' });
      }
    }
  }

  const spec = ratioSpecs[settings.ratio];
  const progressPct =
    timeline.totalDurationSec > 0
      ? Math.min(100, (elapsedSec / timeline.totalDurationSec) * 100)
      : 0;
  const exportDisabled =
    !canDownload ||
    waitingInitialHistory ||
    modeFrames.length === 0 ||
    allIncludedUnavailable;

  let loadNote: string | null = null;
  if (waitingInitialHistory) loadNote = 'Loading step history…';
  else if (waitingForGridWarmup) loadNote = 'Loading cameras…';
  else if (effectiveMode === 'single' && visualStore.pendingActiveCount > 0)
    loadNote = 'Loading screenshots…';

  return (
    <div className="tl-studio" role="region" aria-label="Share timelapse">
      <header className="tl-header">
        <div className="tl-header-start">
          <button
            type="button"
            className="ghost tl-back"
            onClick={onClose}
            disabled={exportBusy}
          >
            <BackIcon />
            <span>Back</span>
          </button>
          <h1
            ref={headingRef}
            tabIndex={-1}
            className="tl-header-title"
            title={modeTaskTitle}
          >
            {modeTaskTitle}
          </h1>
          {loadNote === null ? null : (
            <span className="tl-load-note">{loadNote}</span>
          )}
          {newStepCount > 0 ? (
            <button
              type="button"
              className="ghost tl-update-steps-btn"
              disabled={exportBusy}
              onClick={() => {
                setSnapshot(captureSnapshot(steps.frames));
              }}
            >
              {String(newStepCount)}{' '}
              {newStepCount === 1 ? 'new step' : 'new steps'} · Update
            </button>
          ) : null}
        </div>
        {hasMultiAgents ? (
          <div
            className="tl-segmented"
            role="group"
            aria-label="Timelapse layout"
          >
            <button
              type="button"
              disabled={exportBusy}
              aria-pressed={effectiveMode === 'grid'}
              data-selected={effectiveMode === 'grid' ? '' : undefined}
              onClick={() => {
                switchLayoutMode('grid');
              }}
            >
              Grid ({String(allAgents.length)})
            </button>
            <button
              type="button"
              disabled={exportBusy}
              aria-pressed={effectiveMode === 'single'}
              data-selected={effectiveMode === 'single' ? '' : undefined}
              onClick={() => {
                switchLayoutMode('single');
              }}
            >
              Single
            </button>
          </div>
        ) : null}
      </header>

      {!canDownload ? (
        <div className="tl-banner" role="status">
          <span>
            This host does not support file downloads. Open this task in the web
            Monitor to download MP4 or GIF files.
          </span>
          {surface.webMonitorUrl === undefined ? null : (
            <a
              className="ghost tl-restore-btn"
              href={surface.webMonitorUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              Open web Monitor
            </a>
          )}
        </div>
      ) : null}

      {unavailableCount > 0 && visualStore.unavailable.message !== null ? (
        <div className="tl-banner tl-banner-warning" role="status">
          <span>
            {allIncludedUnavailable
              ? `All ${String(includedEntries.length)} included screenshots are unavailable. ${visualStore.unavailable.message}`
              : `${String(unavailableCount)} of ${String(includedEntries.length)} included screenshots are unavailable. ${visualStore.unavailable.message}`}
          </span>
          {allIncludedUnavailable ? null : (
            <button
              type="button"
              className="ghost tl-restore-btn"
              disabled={exportBusy}
              onClick={hideUnavailableSteps}
            >
              Hide unavailable steps
            </button>
          )}
        </div>
      ) : null}

      {exportJob.kind !== 'idle' ? (
        <div className="tl-banner" role="group" aria-label="Export progress">
          <div className="tl-banner-row">
            <span>{exportJob.progress.stage}</span>
            <span className="tl-mono">
              {String(exportJob.progress.percent)}%
            </span>
          </div>
          <div className="tl-progress-track">
            <div
              className="tl-progress-fill"
              style={{ width: `${String(exportJob.progress.percent)}%` }}
            />
          </div>
        </div>
      ) : null}

      {exportError !== null ? (
        <div className="tl-banner tl-banner-error" role="alert">
          <span>{exportError}</span>
          <button
            type="button"
            className="ghost tl-restore-btn"
            onClick={() => {
              setExportError(null);
            }}
          >
            Dismiss
          </button>
        </div>
      ) : null}

      <main className="tl-main">
        <section className="tl-stage-surface" aria-label="Timelapse preview">
          <div
            className="tl-stage-frame"
            style={{
              aspectRatio: String(spec.aspect),
              maxWidth: `${String(spec.previewMaxWidth)}px`,
            }}
            onClick={togglePlaying}
          >
            <canvas ref={canvasRef} className="tl-canvas" />
          </div>
        </section>

        <div className="tl-playback">
          <button
            type="button"
            className="tl-play-btn"
            aria-label={playing ? 'Pause timelapse' : 'Play timelapse'}
            onClick={togglePlaying}
          >
            {playing ? <PauseIcon /> : <PlayIcon />}
          </button>
          <div className="tl-scrubber">
            <span className="tl-scrubber-rail" aria-hidden="true">
              <span
                className="tl-scrubber-fill"
                style={{ width: `${String(progressPct)}%` }}
              />
            </span>
            <input
              type="range"
              className="tl-scrubber-input"
              min={0}
              max={Math.max(0.05, timeline.totalDurationSec)}
              step={0.05}
              value={Math.min(elapsedSec, timeline.totalDurationSec)}
              aria-label="Timelapse position"
              aria-valuetext={`${formatTimecode(elapsedSec)} of ${formatTimecode(timeline.totalDurationSec)}`}
              onChange={(event) => {
                seekTo(Number(event.currentTarget.value));
              }}
            />
          </div>
          <span className="tl-timecode tl-mono">
            {formatTimecode(elapsedSec)} /{' '}
            {formatTimecode(timeline.totalDurationSec)}
          </span>
        </div>

        <QuietControlBar
          settings={settings}
          includedCount={timeline.includedSteps.length}
          totalCount={timeline.allSteps.length}
          stepsOpen={stepsOpen}
          stepsDrawerId={stepsDrawerId}
          visible={visible}
          onToggleSteps={() => {
            setStepsOpen((open) => !open);
          }}
          onUpdate={updateSettings}
          action={
            exportBusy ? (
              <button
                ref={cancelButtonRef}
                type="button"
                className="ghost"
                aria-disabled={exportJob.kind === 'cancelling'}
                onClick={() => {
                  if (exportJob.kind === 'running') cancelExport();
                }}
              >
                {exportJob.kind === 'cancelling' ? 'Cancelling…' : 'Cancel'}
              </button>
            ) : (
              <DownloadSplitButton
                disabled={exportDisabled}
                visible={visible}
                mainButtonRef={downloadButtonRef}
                durationSeconds={settings.durationSeconds}
                mp4Budget={mp4Budget}
                gifBudget={gifBudget}
                onDownload={(chosen) => {
                  void startLocalExport(chosen);
                }}
              />
            )
          }
        />

        <div className="tl-subbar">
          <span className="tl-strip-privacy">
            Rendered locally · review clip for sensitive info before sharing
          </span>
          {partialHistoryNote !== null ? (
            <span className="tl-budget-note" role="status">
              {partialHistoryNote}
            </span>
          ) : null}
          {mp4Budget.omittedStepCount > 0 ? (
            <span className="tl-budget-note" role="status">
              {String(settings.durationSeconds)}s MP4 holds{' '}
              {String(mp4Budget.bodyFrames)} frames —{' '}
              {String(mp4Budget.omittedStepCount)}{' '}
              {mp4Budget.omittedStepCount === 1 ? 'step' : 'steps'} won’t
              appear. Choose a longer length or trim steps.
            </span>
          ) : null}
        </div>

        {stepsOpen && timeline.allSteps.length > 0 ? (
          <StepStrip
            id={stepsDrawerId}
            timeline={timeline}
            settings={settings}
            activeKey={sampledUi.segment?.key ?? null}
            thumbnails={visualStore.thumbnails}
            hasMulti={effectiveMode === 'grid' && modeAgents.length > 1}
            onSeekSec={seekTo}
            onToggleSkip={toggleSkipStep}
            onRestoreAll={() => {
              updateSettings({ skippedIds: [] });
            }}
          />
        ) : null}
      </main>

      {toast !== null ? (
        <div className="tl-toast" role="status" aria-live="polite">
          {toast}
        </div>
      ) : null}
    </div>
  );
}
