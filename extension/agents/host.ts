declare const VENTRILO_EMBEDDED: boolean;
// Build-time selection keeps the host SDK out of the ordinary web bundle.
export const monitorHost =
  typeof VENTRILO_EMBEDDED !== 'undefined' && VENTRILO_EMBEDDED
    ? await import('./app.ts')
    : undefined;
