interface RetirementResult {
  readonly build: string;
  readonly retired: number;
  readonly refreshRequired: boolean;
  readonly reasons: readonly string[];
}

// Serialized into MAIN. The document's scheduler retains its page-held
// callbacks and observers. Only transient controllers retire here.
export function retireMainRuntime(
  build: string,
  namespace: string,
  untilMs: number,
): RetirementResult {
  if (!/^[a-f0-9]{64}$/u.test(build))
    throw new Error('The content runtime build is invalid.');
  // Only this extension's own slots: another Ventrilo extension's page runtime
  // in the same document is never retired here.
  if (!/^(?::[a-p]{32})?$/u.test(namespace))
    throw new Error('The content runtime namespace is invalid.');
  if (!Number.isFinite(untilMs) || Date.now() >= untilMs)
    return {
      build,
      retired: 0,
      refreshRequired: true,
      reasons: [
        'The retirement deadline expired before page cleanup. Refresh this page.',
      ],
    };
  // Only an own property is this runtime's: a named element (<div
  // id="ventriloCaptureBuild">) makes the same name resolve on window.
  const own = (key: string): unknown =>
    Object.hasOwn(window, key) ? Reflect.get(window, key) : undefined;
  let retired = 0;
  let refreshRequired = false;
  const reasons: string[] = [];
  for (const key of [
    `ventriloPopupRelay${namespace}`,
    `ventriloUploadActivation${namespace}`,
  ]) {
    try {
      const owner = own(key);
      if (owner === undefined) continue;
      if (
        typeof owner !== 'object' ||
        owner === null ||
        !('build' in owner) ||
        typeof owner.build !== 'string' ||
        !/^[a-f0-9]{64}$/u.test(owner.build) ||
        !('finish' in owner) ||
        typeof owner.finish !== 'function'
      )
        throw new Error(`The ${key} controller has no safe teardown method.`);
      if (owner.build === build) continue;
      Reflect.apply(owner.finish, owner, []);
      if (own(key) !== undefined)
        throw new Error(`The ${key} controller did not finish teardown.`);
      retired++;
    } catch (cause) {
      refreshRequired = true;
      reasons.push(
        (cause instanceof Error ? cause.message : String(cause)).slice(0, 512),
      );
    }
  }
  return { build, retired, refreshRequired, reasons };
}

// Serialized into ISOLATED. Invalidate the build before touching old leases.
export function retireIsolatedRuntime(
  build: string,
  untilMs: number,
): RetirementResult {
  if (!/^[a-f0-9]{64}$/u.test(build))
    throw new Error('The content runtime build is invalid.');
  if (!Number.isFinite(untilMs) || Date.now() >= untilMs)
    return {
      build,
      retired: 0,
      refreshRequired: true,
      reasons: [
        'The retirement deadline expired before page cleanup. Refresh this page.',
      ],
    };
  // Only an own property is this runtime's: a named element (<div
  // id="ventriloCaptureBuild">) makes the same name resolve on window.
  const own = (key: string): unknown =>
    Object.hasOwn(window, key) ? Reflect.get(window, key) : undefined;
  let retired = 0;
  const pageBuild = own('ventriloPageBuild');
  if (
    (pageBuild !== undefined && pageBuild !== build) ||
    (pageBuild === undefined && own('ventriloPage') !== undefined)
  ) {
    try {
      const pageHelper = own('ventriloPage');
      const dispose: unknown =
        typeof pageHelper === 'function'
          ? Reflect.get(pageHelper, 'dispose')
          : undefined;
      if (typeof dispose === 'function') {
        Reflect.apply(dispose, pageHelper, []);
        retired++;
      }
    } catch (cause) {
      return {
        build,
        retired: 0,
        refreshRequired: true,
        reasons: [
          (cause instanceof Error ? cause.message : String(cause)).slice(
            0,
            512,
          ),
        ],
      };
    }
    delete window.ventriloPage;
    delete window.ventriloPageBuild;
  }
  // A snapshot bundle of another build loses its entry points, and with them
  // the bundle's per-document resource cache; the next snapshot installs the
  // current build.
  const snapshotBuild = own('ventriloSnapshotBuild');
  if (snapshotBuild !== undefined && snapshotBuild !== build) {
    try {
      const snapshot = own('ventriloSnapshot');
      const dispose: unknown =
        typeof snapshot === 'function'
          ? Reflect.get(snapshot, 'dispose')
          : undefined;
      if (typeof dispose !== 'function')
        throw new Error(
          'The snapshot helper has no safe teardown method. Reload this page.',
        );
      Reflect.apply(dispose, snapshot, []);
    } catch (cause) {
      return {
        build,
        retired: 0,
        refreshRequired: true,
        reasons: [
          (cause instanceof Error ? cause.message : String(cause)).slice(
            0,
            512,
          ),
        ],
      };
    }
    delete window.ventriloSnapshot;
    delete window.ventriloSnapshotBuild;
  }
  const overlayBuild = own('ventriloLiveOverlayBuild');
  const overlayReasons: string[] = [];
  if (
    (overlayBuild !== undefined && overlayBuild !== build) ||
    (overlayBuild === undefined && own('ventriloLiveOverlay') !== undefined)
  ) {
    // Isolate cosmetic overlay teardown failures so they never block retiring
    // the capture runtime or require a page refresh for browser commands.
    try {
      const overlay = own('ventriloLiveOverlay');
      const dispose: unknown =
        typeof overlay === 'object' && overlay !== null
          ? Reflect.get(overlay, 'dispose')
          : undefined;
      if (typeof dispose === 'function') {
        Reflect.apply(dispose, overlay, []);
        retired++;
      } else {
        overlayReasons.push(
          'The live tab overlay helper had no teardown method and was cleared.',
        );
      }
    } catch (cause) {
      overlayReasons.push(
        (cause instanceof Error ? cause.message : String(cause)).slice(0, 512),
      );
    }
    delete window.ventriloLiveOverlay;
    delete window.ventriloLiveOverlayBuild;
  }
  const claimed = own('ventriloCaptureBuild');
  if (claimed === build)
    return {
      build,
      retired,
      refreshRequired: false,
      reasons: overlayReasons,
    };
  if (
    claimed !== undefined &&
    (typeof claimed !== 'string' || !/^[a-f0-9]{64}$/u.test(claimed))
  )
    return {
      build,
      retired,
      refreshRequired: true,
      reasons: [
        'A previous page retirement did not acknowledge safe cleanup. Refresh this page.',
      ],
    };
  if (
    claimed === undefined &&
    (own('ventriloMeasuredPage') !== undefined ||
      own('ventriloMonitorCaptureLease') !== undefined ||
      own('ventriloCaptureObservation') !== undefined ||
      own('ventriloFindSession') !== undefined ||
      own('ventriloPreparedUpload') !== undefined)
  )
    return {
      build,
      retired,
      refreshRequired: true,
      reasons: [
        'The page has capture state with no build owner. Reload this page.',
      ],
    };
  let refreshRequired = false;
  const reasons: string[] = [...overlayReasons];
  window.ventriloCaptureBuild = `retiring:${build}`;
  const controllers: readonly {
    readonly key: string;
    readonly method: 'dispose' | 'release';
    readonly args: readonly unknown[];
  }[] = [
    { key: 'ventriloMonitorCaptureLease', method: 'dispose', args: [false] },
    { key: 'ventriloCaptureObservation', method: 'dispose', args: ['ended'] },
    { key: 'ventriloFindSession', method: 'dispose', args: [] },
    { key: 'ventriloPreparedUpload', method: 'release', args: [] },
    { key: 'ventriloMeasuredPage', method: 'release', args: [] },
  ];
  for (const controller of controllers) {
    try {
      const owner = own(controller.key);
      if (owner === undefined) continue;
      if (typeof owner !== 'object' || owner === null)
        throw new Error(`The ${controller.key} controller is invalid.`);
      const dispose: unknown = Reflect.get(owner, controller.method);
      if (typeof dispose !== 'function')
        throw new Error(`The ${controller.key} controller cannot be retired.`);
      Reflect.apply(dispose, owner, controller.args);
      if (own(controller.key) !== undefined)
        throw new Error(`The ${controller.key} controller retained old state.`);
      retired++;
    } catch (cause) {
      refreshRequired = true;
      reasons.push(
        (cause instanceof Error ? cause.message : String(cause)).slice(0, 512),
      );
    }
  }
  delete window.ventriloNodeIdentity;
  window.ventriloCaptureBuild = refreshRequired ? `retired:${build}` : build;
  return { build, retired, refreshRequired, reasons };
}
