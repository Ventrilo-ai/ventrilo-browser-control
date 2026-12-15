import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';

const maxArchiveEntries = 2_048;
const maxTotalUncompressedBytes = 64 * 1024 * 1024;
const dosFixedTime = 0; // 00:00:00
const dosFixedDate = (0 << 9) | (1 << 5) | 1; // 1980-01-01
const unixRegularFileMode = (0o100644 << 16) >>> 0;
const unixFileTypeMask = 0o170000;
const unixRegularFileType = 0o100000;
const unixDirectoryType = 0o040000;
const unixSymlinkType = 0o120000;
const zipFlagEncrypted = 0x0001;
const zipFlagDataDescriptor = 0x0008;
const zipFlagStrongEncrypted = 0x0040;
const zipFlagEncryptedCentralDir = 0x2000;
// Permitted flags: deflate compression hints (bits 1-2), data descriptor (bit 3), UTF-8 (bit 11).
const zipAllowedFlagsMask = 0x080e;
const zip64EocdSig = 0x06064b50;
const zip64EocdLocatorSig = 0x07064b50;
const zipDataDescriptorSig = 0x08074b50;
const zip64Sentinel16 = 0xffff;
const zip64Sentinel32 = 0xffffffff;
const zip64MinArchiveBytes = 76; // 56-byte ZIP64 EOCD + 20-byte ZIP64 locator
const zip64TailScanWindow = 65_577; // max 64 KiB comment + 22-byte EOCD + 20-byte locator
const forbiddenExtraFields: ReadonlyMap<number, string> = new Map([
  [0x0001, 'ZIP64 extra field'],
  [0x0017, 'strong encryption extra field 0x17'],
  [0x6375, 'Info-ZIP Unicode comment extra field 0x6375'],
  [0x7075, 'Info-ZIP Unicode path extra field 0x7075'],
  [0x9901, 'AES encryption extra field 0x9901'],
]);

function assertSafeEntryName(name: string): void {
  if (name === '' || name.startsWith('/') || name.includes('\\'))
    throw new Error(`Invalid archive entry path: ${name}`);
  if (name.includes('\0') || /^[A-Za-z]:/u.test(name))
    throw new Error(`Unsafe archive entry path: ${name}`);
  for (const segment of name.split('/')) {
    if (segment === '')
      throw new Error(`Empty path segment in archive entry: ${name}`);
    if (segment === '..' || segment === '.')
      throw new Error(`Path traversal in archive entry: ${name}`);
  }
}

export interface ArchiveEntry {
  readonly name: string;
  readonly data: Buffer;
}

function compareArchiveEntries(
  left: ArchiveEntry,
  right: ArchiveEntry,
): number {
  if (left.name < right.name) return -1;
  if (left.name > right.name) return 1;
  return 0;
}

/**
 * Builds a deterministic ZIP archive with sorted POSIX paths, fixed UTC
 * timestamp (1980-01-01 00:00:00), and zero OS-specific extra fields.
 */
export function buildDeterministicZip(
  entries: readonly ArchiveEntry[],
): Buffer {
  const sorted = [...entries].sort(compareArchiveEntries);
  const seenLower = new Set<string>();
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of sorted) {
    assertSafeEntryName(entry.name);
    const folded = entry.name.toLowerCase();
    if (seenLower.has(folded))
      throw new Error(
        `Duplicate or case-colliding archive entry: ${entry.name}`,
      );
    seenLower.add(folded);

    const nameBytes = Buffer.from(entry.name, 'utf8');
    const compressed = deflateRawSync(entry.data, { level: 9 });
    const useDeflate = compressed.length < entry.data.length;
    const payload = useDeflate ? compressed : entry.data;
    const method = useDeflate ? 8 : 0;
    const checksum = crc32(entry.data);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosFixedTime, 10);
    localHeader.writeUInt16LE(dosFixedDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(entry.data.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBytes, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(0x0314, 4); // Unix + version 2.0
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosFixedTime, 12);
    centralHeader.writeUInt16LE(dosFixedDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(entry.data.length, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(unixRegularFileMode, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBytes);
    offset += localHeader.length + nameBytes.length + payload.length;
  }

  const centralDirectory = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(sorted.length, 8);
  eocd.writeUInt16LE(sorted.length, 10);
  eocd.writeUInt32LE(centralDirectory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirectory, eocd]);
}

/**
 * Scans the trailing 64 KiB window of a ZIP or CRX container for a hidden
 * ZIP64 EOCD locator (`PK\x06\x07`) whose 64-bit relative offset points to a
 * ZIP64 EOCD record (`PK\x06\x06`), preventing Minizip Central Directory
 * shadowing via smuggled payloads or extra fields.
 */
export function assertNoHiddenZip64Locator(container: Buffer): void {
  if (container.length < zip64MinArchiveBytes) return;
  const minOffset = Math.max(0, container.length - zip64TailScanWindow);
  const maxEocdOffset = BigInt(container.length - 56);
  for (let index = container.length - 20; index >= minOffset; index -= 1) {
    if (container.readUInt32LE(index) !== zip64EocdLocatorSig) continue;
    const relativeOffset = container.readBigUInt64LE(index + 8);
    if (
      relativeOffset <= maxEocdOffset &&
      container.readUInt32LE(Number(relativeOffset)) === zip64EocdSig
    ) {
      throw new Error('ZIP64 end-of-central-directory locator detected.');
    }
  }
}

function findEocdOffset(zip: Buffer): number {
  const minOffset = Math.max(0, zip.length - 65_557);
  for (let index = zip.length - 22; index >= minOffset; index -= 1) {
    if (zip.readUInt32LE(index) === 0x06054b50) {
      const commentLen = zip.readUInt16LE(index + 20);
      if (index + 22 + commentLen === zip.length) return index;
    }
  }
  throw new Error('ZIP end-of-central-directory record not found.');
}

function assertSafeFlags(flags: number, name: string): void {
  if (
    (flags &
      (zipFlagEncrypted |
        zipFlagStrongEncrypted |
        zipFlagEncryptedCentralDir)) !==
    0
  )
    throw new Error(`Encrypted ZIP entry rejected: ${name}`);
  if ((flags & ~zipAllowedFlagsMask) !== 0)
    throw new Error(
      `Unsupported ZIP general purpose flags 0x${flags.toString(16)} for ${name}.`,
    );
}

function assertSafeExtraField(extra: Buffer, name: string): void {
  let offset = 0;
  while (offset < extra.length) {
    if (offset + 4 > extra.length)
      throw new Error(`Truncated ZIP extra field for ${name}.`);
    const headerId = extra.readUInt16LE(offset);
    const dataSize = extra.readUInt16LE(offset + 2);
    if (offset + 4 + dataSize > extra.length)
      throw new Error(`Truncated ZIP extra field payload for ${name}.`);
    const forbiddenLabel = forbiddenExtraFields.get(headerId);
    if (forbiddenLabel !== undefined)
      throw new Error(`Unsupported ${forbiddenLabel} rejected for ${name}.`);
    offset += 4 + dataSize;
  }
}

function assertSafeHostAttrs(
  versionMadeBy: number,
  externalAttrs: number,
  name: string,
  isDir: boolean,
): void {
  const hostOs = versionMadeBy >> 8;
  // Unix (3) and macOS/Darwin (19) store POSIX st_mode in the high 16 bits.
  if (hostOs !== 3 && hostOs !== 19) return;
  const fileType = (externalAttrs >>> 16) & unixFileTypeMask;
  if (fileType === unixSymlinkType)
    throw new Error(`Symlink entry rejected in ZIP: ${name}`);
  if (fileType === 0) return;
  if (isDir) {
    if (fileType !== unixDirectoryType)
      throw new Error(`Non-directory mode on ZIP directory entry: ${name}`);
    return;
  }
  if (fileType !== unixRegularFileType)
    throw new Error(`Unsupported special file entry rejected in ZIP: ${name}`);
}

interface CentralEntry {
  readonly name: string;
  readonly nameBytes: Buffer;
  readonly flags: number;
  readonly method: number;
  readonly expectedCrc: number;
  readonly compSize: number;
  readonly uncompSize: number;
  readonly localOffset: number;
}

interface LocalSpan {
  readonly start: number;
  readonly end: number;
}

function resolveDataDescriptorEnd(
  zip: Buffer,
  centralOffset: number,
  dataEnd: number,
  entry: CentralEntry,
): number {
  const hasSignedDescriptor =
    dataEnd + 16 <= centralOffset &&
    zip.readUInt32LE(dataEnd) === zipDataDescriptorSig &&
    zip.readUInt32LE(dataEnd + 4) === entry.expectedCrc &&
    zip.readUInt32LE(dataEnd + 8) === entry.compSize &&
    zip.readUInt32LE(dataEnd + 12) === entry.uncompSize;
  if (hasSignedDescriptor) return dataEnd + 16;

  const hasUnsignedDescriptor =
    dataEnd + 12 <= centralOffset &&
    zip.readUInt32LE(dataEnd) === entry.expectedCrc &&
    zip.readUInt32LE(dataEnd + 4) === entry.compSize &&
    zip.readUInt32LE(dataEnd + 8) === entry.uncompSize;
  if (hasUnsignedDescriptor) return dataEnd + 12;

  throw new Error(
    `Invalid or mismatched ZIP data descriptor for ${entry.name}.`,
  );
}

function inflateRawExact(
  raw: Buffer,
  maxOutputLength: number,
  name: string,
): Buffer {
  // @types/node omits the `{ info: true }` return overload, so narrow from `unknown`.
  const result: unknown = inflateRawSync(raw, { maxOutputLength, info: true });
  if (
    typeof result !== 'object' ||
    result === null ||
    !('buffer' in result) ||
    !('engine' in result) ||
    !Buffer.isBuffer(result.buffer) ||
    typeof result.engine !== 'object' ||
    result.engine === null ||
    !('bytesWritten' in result.engine) ||
    typeof result.engine.bytesWritten !== 'number'
  ) {
    throw new Error(`Unexpected DEFLATE inflate result for ${name}.`);
  }
  if (result.engine.bytesWritten !== raw.length)
    throw new Error(
      `Trailing compressed bytes after DEFLATE stream for ${name}.`,
    );
  return result.buffer;
}

function readLocalEntry(
  zip: Buffer,
  centralOffset: number,
  entry: CentralEntry,
): { readonly content: Buffer; readonly span: LocalSpan } {
  if (entry.localOffset + 30 > centralOffset)
    throw new Error(`Truncated local file header for ${entry.name}.`);
  if (zip.readUInt32LE(entry.localOffset) !== 0x04034b50)
    throw new Error(`Invalid local file header signature for ${entry.name}.`);

  const localFlags = zip.readUInt16LE(entry.localOffset + 6);
  const localMethod = zip.readUInt16LE(entry.localOffset + 8);
  const localCrc = zip.readUInt32LE(entry.localOffset + 14);
  const localCompSize = zip.readUInt32LE(entry.localOffset + 18);
  const localUncompSize = zip.readUInt32LE(entry.localOffset + 22);
  const localNameLen = zip.readUInt16LE(entry.localOffset + 26);
  const localExtraLen = zip.readUInt16LE(entry.localOffset + 28);

  if (localCompSize === zip64Sentinel32 || localUncompSize === zip64Sentinel32)
    throw new Error('ZIP64 archives are not supported.');

  const localNameEnd = entry.localOffset + 30 + localNameLen;
  const dataStart = localNameEnd + localExtraLen;
  const dataEnd = dataStart + entry.compSize;
  if (dataEnd > centralOffset)
    throw new Error(`Truncated entry payload for ${entry.name}.`);

  assertSafeExtraField(zip.subarray(localNameEnd, dataStart), entry.name);
  const localNameBytes = zip.subarray(entry.localOffset + 30, localNameEnd);
  if (!localNameBytes.equals(entry.nameBytes))
    throw new Error(
      `Local and central file header filename mismatch for ${entry.name}.`,
    );
  if (localFlags !== entry.flags)
    throw new Error(
      `Local and central file header flags mismatch for ${entry.name}.`,
    );
  if (localMethod !== entry.method)
    throw new Error(
      `Local and central file header compression method mismatch for ${entry.name}.`,
    );

  const lfhExact =
    localCrc === entry.expectedCrc &&
    localCompSize === entry.compSize &&
    localUncompSize === entry.uncompSize;
  const hasDataDescriptor = (entry.flags & zipFlagDataDescriptor) !== 0;
  const lfhZero =
    localCrc === 0 && localCompSize === 0 && localUncompSize === 0;
  if (!lfhExact && !(hasDataDescriptor && lfhZero))
    throw new Error(
      `Local and central file header metadata mismatch for ${entry.name}.`,
    );
  const entryEnd = hasDataDescriptor
    ? resolveDataDescriptorEnd(zip, centralOffset, dataEnd, entry)
    : dataEnd;

  const raw = zip.subarray(dataStart, dataEnd);
  let content: Buffer;
  if (entry.method === 0) {
    content = Buffer.from(raw);
  } else if (entry.method === 8) {
    content = inflateRawExact(raw, entry.uncompSize + 1, entry.name);
  } else {
    throw new Error(
      `Unsupported ZIP compression method ${String(entry.method)} for ${entry.name}.`,
    );
  }
  if (content.length !== entry.uncompSize)
    throw new Error(`Uncompressed size mismatch for ${entry.name}.`);
  if (crc32(content) !== entry.expectedCrc)
    throw new Error(`CRC-32 mismatch for ${entry.name}.`);
  return { content, span: { start: entry.localOffset, end: entryEnd } };
}

function assertContiguousLocalSpans(
  spans: readonly LocalSpan[],
  centralOffset: number,
): void {
  const sorted = [...spans].sort((left, right) => left.start - right.start);
  let expectedOffset = 0;
  for (const span of sorted) {
    if (span.start < expectedOffset)
      throw new Error('Overlapping ZIP local file entries.');
    if (span.start > expectedOffset)
      throw new Error('Unreferenced data gap in ZIP archive.');
    expectedOffset = span.end;
  }
  if (expectedOffset !== centralOffset)
    throw new Error('Unreferenced data gap in ZIP archive.');
}

/**
 * Strictly parses a ZIP archive in memory via its central directory.
 * Enforces structural parity with Chromium's verifier: rejects ZIP64
 * shadowing/sentinels, multi-disk archives, comments, encryption flags,
 * LFH-vs-CDH mismatches, trailing DEFLATE bytes, overlapping or unreferenced
 * local gaps, trailing CD bytes, duplicates, case collisions, empty segments,
 * path traversal, Unix/macOS symlinks, and oversized payloads. Never writes to
 * disk.
 */
export function readZipStrict(zip: Buffer): ReadonlyMap<string, Buffer> {
  if (zip.length < 22) throw new Error('ZIP archive is too small.');
  const eocdOffset = findEocdOffset(zip);
  const diskNumber = zip.readUInt16LE(eocdOffset + 4);
  const centralDisk = zip.readUInt16LE(eocdOffset + 6);
  const entriesOnDisk = zip.readUInt16LE(eocdOffset + 8);
  const entryCount = zip.readUInt16LE(eocdOffset + 10);
  const centralSize = zip.readUInt32LE(eocdOffset + 12);
  const centralOffset = zip.readUInt32LE(eocdOffset + 16);
  const archiveCommentLen = zip.readUInt16LE(eocdOffset + 20);

  if (archiveCommentLen !== 0)
    throw new Error('ZIP archive comments are not supported.');
  if (
    diskNumber === zip64Sentinel16 ||
    centralDisk === zip64Sentinel16 ||
    entriesOnDisk === zip64Sentinel16 ||
    entryCount === zip64Sentinel16 ||
    centralSize === zip64Sentinel32 ||
    centralOffset === zip64Sentinel32
  ) {
    throw new Error('ZIP64 archives are not supported.');
  }
  if (diskNumber !== 0 || centralDisk !== 0)
    throw new Error('Multi-disk ZIP archives are not supported.');
  if (entriesOnDisk !== entryCount)
    throw new Error('ZIP disk entry count mismatch.');
  if (entryCount > maxArchiveEntries)
    throw new Error(
      `ZIP exceeds maximum entry budget (${String(maxArchiveEntries)}).`,
    );
  if (centralOffset + centralSize !== eocdOffset) {
    if (
      eocdOffset >= 20 &&
      centralOffset + centralSize <= eocdOffset - 20 &&
      zip.readUInt32LE(eocdOffset - 20) === zip64EocdLocatorSig
    ) {
      throw new Error('ZIP64 archives are not supported.');
    }
    throw new Error('ZIP central directory bounds are invalid.');
  }

  assertNoHiddenZip64Locator(zip);

  const entries = new Map<string, Buffer>();
  const seenLower = new Set<string>();
  const localSpans: LocalSpan[] = [];
  let totalBytes = 0;
  let cursor = centralOffset;

  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > centralOffset + centralSize)
      throw new Error('Truncated ZIP central directory header.');
    if (zip.readUInt32LE(cursor) !== 0x02014b50)
      throw new Error('Invalid ZIP central directory signature.');
    const versionMadeBy = zip.readUInt16LE(cursor + 4);
    const flags = zip.readUInt16LE(cursor + 8);
    const method = zip.readUInt16LE(cursor + 10);
    const expectedCrc = zip.readUInt32LE(cursor + 16);
    const compSize = zip.readUInt32LE(cursor + 20);
    const uncompSize = zip.readUInt32LE(cursor + 24);
    const nameLen = zip.readUInt16LE(cursor + 28);
    const extraLen = zip.readUInt16LE(cursor + 30);
    const commentLen = zip.readUInt16LE(cursor + 32);
    const diskNumberStart = zip.readUInt16LE(cursor + 34);
    const externalAttrs = zip.readUInt32LE(cursor + 38);
    const localOffset = zip.readUInt32LE(cursor + 42);

    if (
      compSize === zip64Sentinel32 ||
      uncompSize === zip64Sentinel32 ||
      localOffset === zip64Sentinel32 ||
      diskNumberStart === zip64Sentinel16
    ) {
      throw new Error('ZIP64 archives are not supported.');
    }
    if (diskNumberStart !== 0)
      throw new Error('Multi-disk ZIP archives are not supported.');
    if (commentLen !== 0)
      throw new Error('ZIP entry comments are not supported.');

    const nameEnd = cursor + 46 + nameLen;
    if (nameEnd + extraLen + commentLen > centralOffset + centralSize)
      throw new Error('Truncated ZIP central directory entry.');
    const nameBytes = zip.subarray(cursor + 46, nameEnd);
    const name = nameBytes.toString('utf8');
    const extraBytes = zip.subarray(nameEnd, nameEnd + extraLen);
    cursor = nameEnd + extraLen + commentLen;

    assertSafeFlags(flags, name);
    assertSafeExtraField(extraBytes, name);
    const isDir = name.endsWith('/');
    assertSafeHostAttrs(versionMadeBy, externalAttrs, name, isDir);

    const normalizedName = isDir ? name.slice(0, -1) : name;
    assertSafeEntryName(normalizedName);
    const folded = normalizedName.toLowerCase();
    if (seenLower.has(folded))
      throw new Error(`Duplicate or case-colliding ZIP entry: ${name}`);
    seenLower.add(folded);

    if (isDir && uncompSize !== 0)
      throw new Error(
        `Directory entry must have zero uncompressed size: ${name}`,
      );

    totalBytes += uncompSize;
    if (totalBytes > maxTotalUncompressedBytes)
      throw new Error('ZIP uncompressed payload exceeds size budget.');

    const { content, span } = readLocalEntry(zip, centralOffset, {
      name,
      nameBytes,
      flags,
      method,
      expectedCrc,
      compSize,
      uncompSize,
      localOffset,
    });
    localSpans.push(span);
    if (!isDir) entries.set(name, content);
  }

  if (cursor !== centralOffset + centralSize)
    throw new Error('ZIP central directory has trailing data.');

  assertContiguousLocalSpans(localSpans, centralOffset);
  return entries;
}
