// Binary files Wrangler bundles as data (see `rules` in wrangler.json).
declare module '*.jpg' {
  const bytes: ArrayBuffer;
  export default bytes;
}
declare module '*.woff2' {
  const bytes: ArrayBuffer;
  export default bytes;
}
