import {
  createHash,
  createPublicKey,
  timingSafeEqual,
  verify,
} from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { z } from 'zod';

import {
  assertNoHiddenZip64Locator,
  readZipStrict,
} from './deterministic-zip.ts';
import { extensionId, productionTarget } from './extension-defines.ts';
import { walkRegularFiles } from './walk-dir.ts';

/**
 * Official Chromium Chrome Web Store publisher public key SHA-256 digests
 * (`components/crx_file/crx_verifier.cc`: `kPublisherKeyHash` / `kPublisherKeyHashAlt`).
 */
export const cwsPublisherKeyHashes: ReadonlySet<string> = new Set([
  'b5e4096227b83f82101fc2aa49f2a251accde3d98471464dd17d1819b43786b0',
  '61f7f2a6bfcf74cd0bc1fe2497cc9b04254c658f79f2145392867ea8366367cf',
]);

export const cwsExpectedUpdateUrl =
  'https://clients2.google.com/service/update2/crx';

const crxReservedPaths: ReadonlySet<string> = new Set([
  '_metadata/verified_contents.json',
]);

const installedDirReservedPaths: ReadonlySet<string> = new Set([
  '_metadata/verified_contents.json',
  '_metadata/computed_hashes.json',
]);

const forbiddenCrxHeaderTokens: readonly Buffer[] = [
  Buffer.from([0x50, 0x4b, 0x05, 0x06]), // PK\x05\x06 (ZIP EOCD)
  Buffer.from([0x50, 0x4b, 0x06, 0x07]), // PK\x06\x07 (ZIP64 EOCD locator)
];

type ProtoField =
  | {
      readonly fieldNumber: number;
      readonly wireType: 2;
      readonly bytes: Buffer;
    }
  | {
      readonly fieldNumber: number;
      readonly wireType: 0 | 1 | 5;
    };

/**
 * Decodes an unsigned 32-bit Protobuf varint (at most 5 bytes, <= 0xffffffff)
 * for message tags and wire-type-2 lengths so 64-bit overlong tags cannot
 * alias C++ Protobuf's 32-bit field numbers.
 */
function readVarint32(
  data: Buffer,
  start: number,
  label: string,
): { readonly value: number; readonly next: number } {
  let value = 0;
  let shift = 0;
  let index = start;
  while (index < data.length) {
    const byte = data[index];
    if (byte === undefined)
      throw new Error(`Truncated protobuf ${label} varint.`);
    index += 1;
    if (shift === 28 && ((byte & 0x80) !== 0 || (byte & 0x7f) > 0x0f))
      throw new Error(`Protobuf ${label} varint exceeds 32 bits.`);
    value += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) return { value, next: index };
    shift += 7;
  }
  throw new Error(`Truncated protobuf ${label} varint.`);
}

/**
 * Skips a standard 64-bit Protobuf wire-type-0 varint (up to 10 bytes, with
 * the 10th byte carrying at most bit 63, supporting negative int32/int64 and
 * large uint64 values in forward-compatible additive fields).
 */
function skipVarint64(data: Buffer, start: number): number {
  let index = start;
  for (let count = 0; count < 10; count += 1) {
    const byte = data[index];
    if (byte === undefined) throw new Error('Truncated protobuf varint.');
    index += 1;
    if (count === 9) {
      if ((byte & 0x80) !== 0 || byte > 0x01)
        throw new Error('Protobuf 64-bit varint overflow.');
      return index;
    }
    if ((byte & 0x80) === 0) return index;
  }
  throw new Error('Protobuf 64-bit varint overflow.');
}

function parseProtoFields(data: Buffer): readonly ProtoField[] {
  const fields: ProtoField[] = [];
  let cursor = 0;
  while (cursor < data.length) {
    const tag = readVarint32(data, cursor, 'tag');
    cursor = tag.next;
    const fieldNumber = tag.value >>> 3;
    if (fieldNumber === 0) throw new Error('Invalid protobuf field number.');
    const wireType = tag.value & 7;
    if (wireType === 0) {
      cursor = skipVarint64(data, cursor);
      fields.push({ fieldNumber, wireType: 0 });
    } else if (wireType === 1) {
      if (cursor + 8 > data.length)
        throw new Error('Truncated 64-bit protobuf field.');
      cursor += 8;
      fields.push({ fieldNumber, wireType: 1 });
    } else if (wireType === 2) {
      const length = readVarint32(data, cursor, 'length');
      if (length.value > 0x7fffffff)
        throw new Error('Protobuf length-delimited field exceeds 31-bit cap.');
      const end = length.next + length.value;
      if (end > data.length)
        throw new Error('Truncated length-delimited protobuf field.');
      fields.push({
        fieldNumber,
        wireType: 2,
        bytes: data.subarray(length.next, end),
      });
      cursor = end;
    } else if (wireType === 5) {
      if (cursor + 4 > data.length)
        throw new Error('Truncated 32-bit protobuf field.');
      cursor += 4;
      fields.push({ fieldNumber, wireType: 5 });
    } else {
      throw new Error(
        `Unsupported CRX3 protobuf wire type ${String(wireType)}.`,
      );
    }
  }
  return fields;
}

function requireUniqueBytesField(
  fields: readonly ProtoField[],
  fieldNumber: number,
  label: string,
): Buffer {
  const matches = fields.filter((field) => field.fieldNumber === fieldNumber);
  if (matches.length === 0) throw new Error(`CRX3 is missing ${label}.`);
  if (matches.length > 1)
    throw new Error(`Duplicate CRX3 protobuf field for ${label}.`);
  const match = matches[0];
  if (match?.wireType !== 2)
    throw new Error(`Invalid protobuf wire type for ${label}.`);
  return match.bytes;
}

function crxIdFromBytes(bytes: Buffer): string {
  if (bytes.length !== 16)
    throw new Error(`Expected 16-byte crx_id, got ${String(bytes.length)}.`);
  return Array.from(bytes, (byte) =>
    String.fromCharCode(97 + (byte >> 4), 97 + (byte & 15)),
  ).join('');
}

function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function verifyProof(
  proofBytes: Buffer,
  signedPayload: Buffer,
  expectedKeyType: 'rsa' | 'ec',
): {
  readonly pubKey: Buffer;
  readonly pubKeyHash: string;
  readonly valid: boolean;
} {
  const fields = parseProtoFields(proofBytes);
  const pubKey = requireUniqueBytesField(
    fields,
    1,
    'AsymmetricKeyProof.public_key',
  );
  const signature = requireUniqueBytesField(
    fields,
    2,
    'AsymmetricKeyProof.signature',
  );
  const pubKeyHash = sha256Hex(pubKey);
  const keyObj = createPublicKey({ key: pubKey, format: 'der', type: 'spki' });
  if (keyObj.asymmetricKeyType !== expectedKeyType)
    throw new Error(
      `CRX3 proof key type mismatch: expected ${expectedKeyType}, got ${String(keyObj.asymmetricKeyType)}.`,
    );
  const valid = verify('sha256', signedPayload, keyObj, signature);
  return { pubKey, pubKeyHash, valid };
}

export interface Crx3VerificationOptions {
  readonly expectedItemKey: string;
  readonly publisherKeyHashes?: ReadonlySet<string>;
}

export interface VerifiedCrx3 {
  readonly crxId: string;
  readonly publisherProofHash: string;
  readonly itemKeyHash: string;
  readonly zipBytes: Buffer;
}

/**
 * Verifies a CRX3 container's cryptographic envelope before returning its
 * embedded ZIP payload. Requires BOTH a valid Chrome Web Store publisher proof
 * AND a valid item-key proof matching `expectedItemKey` and `signed_header_data.crx_id`.
 */
export function verifyCrx3Envelope(
  crx: Buffer,
  options: Crx3VerificationOptions,
): VerifiedCrx3 {
  const publisherHashes = options.publisherKeyHashes ?? cwsPublisherKeyHashes;
  if (crx.length < 12) throw new Error('CRX3 file is too small.');
  if (crx.subarray(0, 4).toString('ascii') !== 'Cr24')
    throw new Error('Invalid CRX magic header (expected Cr24).');
  const version = crx.readUInt32LE(4);
  if (version !== 3)
    throw new Error(`Unsupported CRX version ${String(version)} (expected 3).`);
  const headerLength = crx.readUInt32LE(8);
  const zipStart = 12 + headerLength;
  if (headerLength === 0 || zipStart > crx.length)
    throw new Error('Invalid CRX3 header length.');

  const headerBytes = crx.subarray(12, zipStart);
  for (const token of forbiddenCrxHeaderTokens) {
    if (headerBytes.includes(token))
      throw new Error(
        'CRX3 header contains forbidden ZIP end-of-central-directory signature.',
      );
  }
  assertNoHiddenZip64Locator(crx);

  const headerFields = parseProtoFields(headerBytes);
  const signedHeaderData = requireUniqueBytesField(
    headerFields,
    10000,
    'CrxFileHeader.signed_header_data',
  );
  const signedFields = parseProtoFields(signedHeaderData);
  const crxIdBytes = requireUniqueBytesField(
    signedFields,
    1,
    'SignedData.crx_id',
  );

  const crxId = crxIdFromBytes(crxIdBytes);
  const expectedItemDer = Buffer.from(options.expectedItemKey, 'base64');
  const expectedId = extensionId(options.expectedItemKey);
  if (crxId !== expectedId)
    throw new Error(
      `CRX3 item ID mismatch: expected ${expectedId}, got ${crxId}.`,
    );

  const zipBytes = crx.subarray(zipStart);
  const lenPrefix = Buffer.alloc(4);
  lenPrefix.writeUInt32LE(signedHeaderData.length, 0);
  const signedPayload = Buffer.concat([
    Buffer.from('CRX3 SignedData\0', 'ascii'),
    lenPrefix,
    signedHeaderData,
    zipBytes,
  ]);

  let publisherProofHash: string | undefined;
  let itemKeyHash: string | undefined;
  for (const field of headerFields) {
    if (field.fieldNumber !== 2 && field.fieldNumber !== 3) continue;
    if (field.wireType !== 2)
      throw new Error(
        `Invalid protobuf wire type for CRX3 proof field ${String(field.fieldNumber)}.`,
      );
    const expectedKeyType = field.fieldNumber === 2 ? 'rsa' : 'ec';
    const proof = verifyProof(field.bytes, signedPayload, expectedKeyType);
    if (!proof.valid)
      throw new Error(`Invalid CRX3 signature for key ${proof.pubKeyHash}.`);
    if (publisherHashes.has(proof.pubKeyHash))
      publisherProofHash = proof.pubKeyHash;
    if (
      proof.pubKey.length === expectedItemDer.length &&
      timingSafeEqual(proof.pubKey, expectedItemDer)
    )
      itemKeyHash = proof.pubKeyHash;
  }

  if (publisherProofHash === undefined)
    throw new Error(
      'CRX3 is missing a valid Chrome Web Store publisher proof.',
    );
  if (itemKeyHash === undefined)
    throw new Error(
      'CRX3 is missing a valid item-key proof matching the expected extension key.',
    );
  return { crxId, publisherProofHash, itemKeyHash, zipBytes };
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value)
      .filter(([, entryValue]) => entryValue !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : 1));
    return `{${entries.map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalJson(entryValue)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

const manifestObjectSchema = z.looseObject({
  version: z.string(),
});

export interface PayloadComparisonResult {
  readonly mode: 'crx3' | 'installed-dir';
  readonly version: string;
  readonly matchedFiles: number;
  readonly reservedMetadataFiles: readonly string[];
}

/**
 * Compares a served CRX3 payload (or local installed directory) against an
 * expected store build map. Fails closed on any extra/missing file, source
 * collision with Chrome's reserved metadata paths, manifest difference beyond
 * the exact CWS `update_url`, or any 1-byte file mismatch.
 */
export function compareExtensionPayloads(
  actual: ReadonlyMap<string, Buffer>,
  expected: ReadonlyMap<string, Buffer>,
  mode: 'crx3' | 'installed-dir',
): PayloadComparisonResult {
  const reserved =
    mode === 'crx3' ? crxReservedPaths : installedDirReservedPaths;
  for (const reservedPath of reserved) {
    if (expected.has(reservedPath))
      throw new Error(
        `Expected build collides with reserved Chrome metadata path: ${reservedPath}`,
      );
  }

  const foundReserved: string[] = [];
  for (const actualPath of actual.keys()) {
    if (reserved.has(actualPath)) {
      foundReserved.push(actualPath);
      continue;
    }
    if (!expected.has(actualPath))
      throw new Error(`Unexpected extra file in ${mode}: ${actualPath}`);
  }

  let matchedFiles = 0;
  let verifiedVersion = '';
  const expectedManifestBytes = expected.get('manifest.json');
  const actualManifestBytes = actual.get('manifest.json');
  if (
    expectedManifestBytes !== undefined &&
    actualManifestBytes !== undefined
  ) {
    const actualManifest: Record<string, unknown> = manifestObjectSchema.parse(
      JSON.parse(actualManifestBytes.toString('utf8')),
    );
    const expectedManifest: Record<string, unknown> =
      manifestObjectSchema.parse(
        JSON.parse(expectedManifestBytes.toString('utf8')),
      );
    const actualVersion = manifestObjectSchema.parse(actualManifest).version;
    const expectedVersion =
      manifestObjectSchema.parse(expectedManifest).version;
    if (actualVersion !== expectedVersion) {
      throw new Error(
        `Version mismatch: ${mode} is v${actualVersion}, expected build is v${expectedVersion}. Check out tag ext-v${actualVersion} and rebuild with --store-zip before verifying.`,
      );
    }
  }
  for (const [expectedPath, expectedBytes] of expected) {
    const actualBytes = actual.get(expectedPath);
    if (actualBytes === undefined)
      throw new Error(`Missing expected file in ${mode}: ${expectedPath}`);

    if (expectedPath === 'manifest.json') {
      const actualManifest: Record<string, unknown> =
        manifestObjectSchema.parse(JSON.parse(actualBytes.toString('utf8')));
      const expectedManifest: Record<string, unknown> =
        manifestObjectSchema.parse(JSON.parse(expectedBytes.toString('utf8')));
      if (expectedManifest['key'] !== undefined)
        throw new Error(
          'Expected store manifest must omit `key` (build with --store-zip).',
        );
      if (actualManifest['update_url'] !== cwsExpectedUpdateUrl)
        throw new Error(
          `Unexpected manifest.json update_url: ${JSON.stringify(actualManifest['update_url'])}`,
        );
      const normalizedActual = Object.fromEntries(
        Object.entries(actualManifest).filter(([key]) => key !== 'update_url'),
      );
      if (canonicalJson(normalizedActual) !== canonicalJson(expectedManifest))
        throw new Error(
          'manifest.json differs beyond Chrome Web Store update_url.',
        );
      verifiedVersion = manifestObjectSchema.parse(actualManifest).version;
      matchedFiles += 1;
      continue;
    }

    const actualSha = sha256Hex(actualBytes);
    const expectedSha = sha256Hex(expectedBytes);
    if (actualSha !== expectedSha)
      throw new Error(
        `SHA-256 mismatch for ${expectedPath}: actual=${actualSha} expected=${expectedSha}`,
      );
    matchedFiles += 1;
  }

  return {
    mode,
    version: verifiedVersion,
    matchedFiles,
    reservedMetadataFiles: foundReserved.sort(),
  };
}

export function verifyCrxAgainstZip(
  crxBytes: Buffer,
  expectedStoreZipBytes: Buffer,
  options: Crx3VerificationOptions,
): PayloadComparisonResult & {
  readonly crxId: string;
  readonly publisherProofHash: string;
} {
  const envelope = verifyCrx3Envelope(crxBytes, options);
  const actualFiles = readZipStrict(envelope.zipBytes);
  const expectedFiles = readZipStrict(expectedStoreZipBytes);
  const comparison = compareExtensionPayloads(
    actualFiles,
    expectedFiles,
    'crx3',
  );
  return {
    ...comparison,
    crxId: envelope.crxId,
    publisherProofHash: envelope.publisherProofHash,
  };
}

async function readDirMap(rootDir: string): Promise<Map<string, Buffer>> {
  const files = await walkRegularFiles(rootDir, {
    label: 'installed directory',
  });
  const map = new Map<string, Buffer>();
  for (const file of files) {
    map.set(file.rel, await readFile(file.full));
  }
  return map;
}

async function fetchLiveCrx(itemId: string): Promise<Buffer> {
  const url =
    `https://clients2.google.com/service/update2/crx?response=redirect` +
    `&prodversion=158.0.0.0&acceptformat=crx3&x=id%3D${itemId}%26uc`;
  const response = await fetch(url, {
    headers: {
      'user-agent':
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36',
    },
  });
  if (!response.ok)
    throw new Error(
      `Failed to fetch Chrome Web Store CRX (HTTP ${String(response.status)}).`,
    );
  return Buffer.from(await response.arrayBuffer());
}

function printVerifyHelp(): void {
  console.log(`Verify a Chrome Web Store CRX3 or installed extension against an expected build ZIP

Usage:
  ventrilo-browser-control verify --expected-zip <store.zip> (--live | --crx <file.crx> | --installed-dir <dir>)

Options:
  --expected-zip <path>   Expected deterministic store ZIP to compare against
  --live                  Fetch the live Chrome Web Store CRX3 and verify it
  --crx <path>            Local CRX3 file to verify
  --installed-dir <dir>   Local unpacked/installed extension directory to compare
  -h, --help              Show this help message`);
}

export async function runVerifyCwsCli(
  args: readonly string[] = process.argv.slice(2),
): Promise<void> {
  const { values } = parseArgs({
    args: [...args],
    options: {
      crx: { type: 'string' },
      'installed-dir': { type: 'string' },
      'expected-zip': { type: 'string' },
      live: { type: 'boolean' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help) {
    printVerifyHelp();
    return;
  }
  if (values['expected-zip'] === undefined)
    throw new Error('Provide --expected-zip <path-to-store-zip>.');
  const expectedZip = await readFile(values['expected-zip']);

  if (values['installed-dir'] !== undefined) {
    const installedFiles = await readDirMap(values['installed-dir']);
    const expectedFiles = readZipStrict(expectedZip);
    const result = compareExtensionPayloads(
      installedFiles,
      expectedFiles,
      'installed-dir',
    );
    console.log(
      `INSTALLED DIR MATCHED (note: does not authenticate the CRX3 store envelope): version=${result.version} files=${String(result.matchedFiles)}`,
    );
    return;
  }

  let crxBytes: Buffer;
  if (values.crx !== undefined) {
    crxBytes = await readFile(values.crx);
  } else if (values.live === true) {
    crxBytes = await fetchLiveCrx(extensionId(productionTarget.key));
  } else {
    throw new Error('Provide --live, --crx <file>, or --installed-dir <dir>.');
  }

  const result = verifyCrxAgainstZip(crxBytes, expectedZip, {
    expectedItemKey: productionTarget.key,
  });
  console.log(
    `VERIFIED CRX3: id=${result.crxId} version=${result.version} files=${String(result.matchedFiles)} publisherProof=${result.publisherProofHash.slice(0, 16)}...`,
  );
}

const isDirectVerifyEntrypoint =
  process.argv[1] !== undefined &&
  path.basename(process.argv[1]) === 'verify-cws.ts' &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectVerifyEntrypoint) {
  await runVerifyCwsCli();
}
