declare const VENTRILO_CONTENT_BUILD: string;
declare const VENTRILO_SCHEDULER_BUILD: string;

export const contentRuntimeBuild = VENTRILO_CONTENT_BUILD;
export const schedulerBuild = VENTRILO_SCHEDULER_BUILD;

declare const VENTRILO_RUNTIME_NAMESPACE: string;

/**
 * Suffix of this extension's MAIN-world page slots (scheduler, popup relay,
 * upload activation), from `scripts/extension-defines.ts`. Empty for the
 * production extension, whose names predate it; `:<extension ID>` for any
 * other build, so a second Ventrilo extension in the same profile keeps its own
 * page runtime instead of refusing or retiring this one's.
 */
export const contentRuntimeNamespace = VENTRILO_RUNTIME_NAMESPACE;
