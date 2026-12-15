import { z } from 'zod';

export const pageExclusionsPath = '/monitor/page-exclusions';
const maxWrapperUnwraps = 4;

function ipv4FromMappedIpv6(host: string): string | null {
  const match = /^\[::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/u.exec(host);
  if (match === null) return null;
  const hi = Number.parseInt(match[1] ?? '', 16);
  const lo = Number.parseInt(match[2] ?? '', 16);
  return `${String(hi >>> 8)}.${String(hi & 0xff)}.${String(lo >>> 8)}.${String(lo & 0xff)}`;
}

function canonicalHost(value: string): string {
  const lower = value.toLowerCase();
  if (lower.startsWith('[') && lower.endsWith(']'))
    return ipv4FromMappedIpv6(lower) ?? lower;
  return lower.length > 1 && lower.endsWith('.') && !lower.endsWith('..')
    ? lower.slice(0, -1)
    : lower;
}

function isIpLiteral(host: string): boolean {
  return host.startsWith('[') || /^(?:\d{1,3}\.){3}\d{1,3}$/u.test(host);
}

function hasInvalidHostnameDots(raw: string): boolean {
  return (
    !raw.startsWith('[') &&
    (raw === '' || raw.startsWith('.') || raw.includes('..'))
  );
}

function hasControlOrDelimiter(value: string): boolean {
  if (/[\s/?#@\\%]/u.test(value)) return true;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function parseHostOnlyUrl(
  hostSpec: string,
  bracketedIpv6: boolean,
): URL | null {
  const url = URL.parse(`https://${hostSpec}`);
  if (url === null) return null;
  if (
    url.port !== '' ||
    url.username !== '' ||
    url.password !== '' ||
    url.pathname !== '/' ||
    url.search !== '' ||
    url.hash !== ''
  )
    return null;
  return url.hostname.startsWith('[') === bracketedIpv6 ? url : null;
}

function parseDomainRule(value: string): string | null {
  // Reject whitespace, control chars, percent-escapes, and URL delimiters so a
  // domain rule can only name a host (ASCII DNS, IDNA Unicode, IPv4, or IPv6).
  if (value.length === 0 || hasControlOrDelimiter(value)) return null;
  if (value.startsWith('[') || value.endsWith(']') || value.includes(':')) {
    const bracketed = value.startsWith('[') || value.endsWith(']');
    if (bracketed) {
      if (!value.startsWith('[') || !value.endsWith(']')) return null;
    } else {
      // Require at least two colons for bare IPv6 literals so `host:port` is rejected.
      const firstColon = value.indexOf(':');
      if (!value.includes(':', firstColon + 1)) return null;
    }
    const url = parseHostOnlyUrl(bracketed ? value : `[${value}]`, true);
    return url === null ? null : canonicalHost(url.hostname);
  }
  if (hasInvalidHostnameDots(value)) return null;
  const url = parseHostOnlyUrl(value, false);
  if (url === null || hasInvalidHostnameDots(url.hostname)) return null;
  return canonicalHost(url.hostname);
}

function parseStoredDomainRule(value: string): string | null {
  const strict = parseDomainRule(value);
  if (strict !== null) return strict;
  // Tolerate legacy dot-malformed domain rules persisted by earlier builds so
  // stored accounts and settings remain readable and cleanable.
  if (!/^[a-z0-9.-]+$/iu.test(value)) return null;
  const url = URL.parse(`https://${value}`);
  if (url === null) return null;
  const host = canonicalHost(url.hostname);
  return host.length > 0 && host.length <= 253 ? host : null;
}

/**
 * Normalize an exact-page path for canonical storage and matching: decode
 * RFC 3986 unreserved ASCII percent-escapes, normalize remaining escape hex to
 * uppercase, collapse consecutive slashes, and trim a non-root trailing slash.
 */
function normalizeExactPath(pathname: string): string {
  const decoded = pathname.replace(
    /%([0-9a-f]{2})/giu,
    (_match, hex: string) => {
      const code = Number.parseInt(hex, 16);
      const isUnreserved =
        (code >= 0x41 && code <= 0x5a) ||
        (code >= 0x61 && code <= 0x7a) ||
        (code >= 0x30 && code <= 0x39) ||
        code === 0x2d ||
        code === 0x2e ||
        code === 0x5f ||
        code === 0x7e;
      return isUnreserved ? String.fromCharCode(code) : `%${hex.toUpperCase()}`;
    },
  );
  const collapsed = decoded.replace(/\/{2,}/gu, '/');
  return collapsed.length > 1 && collapsed.endsWith('/')
    ? collapsed.slice(0, -1)
    : collapsed;
}

function exactPageKey(
  url: URL,
  options?: { readonly upgradeDefaultHttp?: boolean },
): string {
  const host = canonicalHost(url.hostname);
  const port = url.port === '' ? '' : `:${url.port}`;
  const protocol =
    options?.upgradeDefaultHttp === true &&
    url.protocol === 'http:' &&
    url.port === ''
      ? 'https:'
      : url.protocol;
  return `${protocol}//${host}${port}${normalizeExactPath(url.pathname)}`;
}

function parseExactPageRule(
  value: string,
  allowLegacyDots: boolean,
): string | null {
  const url = URL.parse(value);
  if (
    url === null ||
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username !== '' ||
    url.password !== '' ||
    url.search !== '' ||
    url.hash !== '' ||
    (!allowLegacyDots && hasInvalidHostnameDots(url.hostname))
  )
    return null;
  return exactPageKey(url);
}

export type UnwrappedExclusionUrl =
  | { readonly kind: 'resolved'; readonly url: URL }
  | { readonly kind: 'malformed' }
  | { readonly kind: 'depth-exceeded' };

function isWrapperProtocol(protocol: string): boolean {
  return protocol === 'view-source:' || protocol === 'filesystem:';
}

/**
 * Unwrap bounded `view-source:` and `filesystem:` wrappers so exclusions match
 * the inner page. Distinguishes malformed inner URLs from nesting past the
 * unwrap cap so callers can fail closed on depth exhaustion.
 */
export function unwrapExclusionUrl(url: URL): UnwrappedExclusionUrl {
  let current = url;
  for (let depth = 0; depth < maxWrapperUnwraps; depth += 1) {
    if (!isWrapperProtocol(current.protocol))
      return { kind: 'resolved', url: current };
    const inner = URL.parse(current.href.slice(current.protocol.length));
    if (inner === null) return { kind: 'malformed' };
    current = inner;
  }
  return isWrapperProtocol(current.protocol)
    ? { kind: 'depth-exceeded' }
    : { kind: 'resolved', url: current };
}

export const pageExclusionDomainSchema = z
  .string()
  .max(254)
  .transform((value) => parseDomainRule(value) ?? '')
  .pipe(z.string().min(1, 'Enter a domain like example.com.').max(253));

const storedDomainRule = z
  .string()
  .max(254)
  .transform((value) => parseStoredDomainRule(value) ?? '')
  .pipe(z.string().min(1).max(253));

function makeExactPageRule(allowLegacyDots: boolean): z.ZodType<string> {
  return z
    .string()
    .max(2048)
    .transform((value, context) => {
      const normalized = parseExactPageRule(value, allowLegacyDots);
      if (normalized === null) {
        context.addIssue({
          code: 'custom',
          message:
            'Enter an HTTP or HTTPS address, without credentials, a query, or a fragment.',
        });
        return z.NEVER;
      }
      return normalized;
    })
    .pipe(z.string().max(2048));
}

export const pageExclusionPageSchema = makeExactPageRule(false);
const storedExactPageRule = makeExactPageRule(true);

export const pageExclusionsSchema = z
  .strictObject({
    domains: z
      .array(pageExclusionDomainSchema)
      .max(128, 'Enter up to 128 domains.'),
    pages: z
      .array(pageExclusionPageSchema)
      .max(128, 'Enter up to 128 page addresses.'),
  })
  .transform(({ domains, pages }) => ({
    domains: [...new Set(domains)],
    pages: [...new Set(pages)],
  }));
export type PageExclusions = z.infer<typeof pageExclusionsSchema>;

/** Tolerant stored/wire reader accepting legacy dot-malformed entries and unknown future fields. */
export const storedPageExclusionsSchema = z
  .object({
    domains: z.array(storedDomainRule).max(128),
    pages: z.array(storedExactPageRule).max(128),
  })
  .transform(({ domains, pages }) => ({
    domains: [...new Set(domains)],
    pages: [...new Set(pages)],
  }));

export const pageExclusionPolicySchema = z.strictObject({
  revision: z.int().nonnegative(),
  exclusions: pageExclusionsSchema,
});
export type PageExclusionPolicy = z.infer<typeof pageExclusionPolicySchema>;

/** Tolerant stored/wire policy reader for SQLite, legacy storage, and Worker->extension sync. */
export const storedPageExclusionPolicySchema = z.object({
  revision: z.int().nonnegative(),
  exclusions: storedPageExclusionsSchema,
});

export const pageExclusionSettingsSchema = z.object({
  policy: storedPageExclusionPolicySchema,
  generation: z.uuid(),
});
export type PageExclusionSettings = z.infer<typeof pageExclusionSettingsSchema>;

export const emptyPageExclusions: PageExclusions = { domains: [], pages: [] };

/** Drop legacy dot-malformed entries that fail current strict write validation. */
export function pruneInvalidPageExclusions(
  rules: PageExclusions,
): PageExclusions {
  const domains = new Set<string>();
  for (const value of rules.domains) {
    const normalized = parseDomainRule(value);
    if (normalized !== null && normalized.length <= 253)
      domains.add(normalized);
  }
  const pages = new Set<string>();
  for (const value of rules.pages) {
    const normalized = parseExactPageRule(value, false);
    if (normalized !== null && normalized.length <= 2048) pages.add(normalized);
  }
  return { domains: [...domains], pages: [...pages] };
}

function matchesDomainRule(host: string, rawRule: string): boolean {
  if (host === '' || hasInvalidHostnameDots(rawRule)) return false;
  const domain = canonicalHost(rawRule);
  if (domain === '') return false;
  if (isIpLiteral(domain)) return host === domain;
  return host === domain || host.endsWith(`.${domain}`);
}

function matchesExactPageRule(pageKey: string, rawRule: string): boolean {
  const parsed = URL.parse(rawRule);
  if (
    parsed === null ||
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    hasInvalidHostnameDots(parsed.hostname)
  )
    return false;
  return exactPageKey(parsed, { upgradeDefaultHttp: true }) === pageKey;
}

export function matchesPageExclusions(
  url: URL,
  rules: PageExclusions,
): boolean {
  const effective = unwrapExclusionUrl(url);
  switch (effective.kind) {
    case 'malformed':
      return false;
    case 'depth-exceeded':
      return rules.domains.length > 0 || rules.pages.length > 0;
    case 'resolved': {
      // Chrome can report a blob document with an origin but no outer hostname.
      const host = canonicalHost(
        effective.url.hostname ||
          (URL.parse(effective.url.origin)?.hostname ?? ''),
      );
      const page =
        effective.url.protocol === 'http:' ||
        effective.url.protocol === 'https:'
          ? exactPageKey(effective.url, { upgradeDefaultHttp: true })
          : null;
      return (
        rules.domains.some((domain) => matchesDomainRule(host, domain)) ||
        (page !== null &&
          rules.pages.some((rule) => matchesExactPageRule(page, rule)))
      );
    }
  }
}
