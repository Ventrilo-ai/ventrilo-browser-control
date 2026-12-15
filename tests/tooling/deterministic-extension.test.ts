import assert from 'node:assert/strict';
import {
  createHash,
  generateKeyPairSync,
  sign,
  type KeyObject,
} from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { crc32, deflateRawSync } from 'node:zlib';

import { z } from 'zod';

import { buildExtension } from '../../scripts/build-extension.ts';
import {
  assertNoHiddenZip64Locator,
  buildDeterministicZip,
  readZipStrict,
} from '../../scripts/deterministic-zip.ts';
import {
  communityKey,
  customTarget,
  extensionId,
  localKey,
  localLoopbackOrigin,
  localTarget,
  onboardingTarget,
  productionTarget,
} from '../../scripts/extension-defines.ts';
import {
  cwsExpectedUpdateUrl,
  runVerifyCwsCli,
  verifyCrx3Envelope,
  verifyCrxAgainstZip,
} from '../../scripts/verify-cws.ts';

function encodeVarint(value: number | bigint): Buffer {
  const bytes: number[] = [];
  let remaining = typeof value === 'bigint' ? value : BigInt(value);
  while (remaining >= 0x80n) {
    bytes.push(Number((remaining & 0x7fn) | 0x80n));
    remaining >>= 7n;
  }
  bytes.push(Number(remaining));
  return Buffer.from(bytes);
}

function encodeVarintField(
  fieldNumber: number,
  value: number | bigint,
): Buffer {
  return Buffer.concat([
    encodeVarint(BigInt(fieldNumber) * 8n),
    encodeVarint(value),
  ]);
}

function encodeBytesField(fieldNumber: number, payload: Buffer): Buffer {
  const tag = encodeVarint(BigInt(fieldNumber) * 8n + 2n);
  const length = encodeVarint(payload.length);
  return Buffer.concat([tag, length, payload]);
}

function encodeProofField(
  fieldNumber: 2 | 3,
  pubDer: Buffer,
  signature: Buffer,
): Buffer {
  return encodeBytesField(
    fieldNumber,
    Buffer.concat([
      encodeBytesField(1, pubDer),
      encodeBytesField(2, signature),
    ]),
  );
}

function buildCrx3SignedPayload(
  signedHeaderData: Buffer,
  zipBytes: Buffer,
): Buffer {
  const lenPrefix = Buffer.alloc(4);
  lenPrefix.writeUInt32LE(signedHeaderData.length, 0);
  return Buffer.concat([
    Buffer.from('CRX3 SignedData\0', 'ascii'),
    lenPrefix,
    signedHeaderData,
    zipBytes,
  ]);
}

function wrapCrx3(header: Buffer, zipBytes: Buffer): Buffer {
  const prefix = Buffer.alloc(12);
  prefix.write('Cr24', 0, 'ascii');
  prefix.writeUInt32LE(3, 4);
  prefix.writeUInt32LE(header.length, 8);
  return Buffer.concat([prefix, header, zipBytes]);
}

function buildSyntheticCrx3(
  zipBytes: Buffer,
  itemKeyPair: {
    readonly publicKey: KeyObject;
    readonly privateKey: KeyObject;
  },
  publisherKeyPair?: {
    readonly publicKey: KeyObject;
    readonly privateKey: KeyObject;
  },
  overrideCrxIdBytes?: Buffer,
): Buffer {
  const itemPubDer = itemKeyPair.publicKey.export({
    type: 'spki',
    format: 'der',
  });
  const crxIdBytes =
    overrideCrxIdBytes ??
    createHash('sha256').update(itemPubDer).digest().subarray(0, 16);
  const signedHeaderData = encodeBytesField(1, crxIdBytes);
  const signedPayload = buildCrx3SignedPayload(signedHeaderData, zipBytes);

  const headerParts: Buffer[] = [
    encodeProofField(
      2,
      itemPubDer,
      sign('sha256', signedPayload, itemKeyPair.privateKey),
    ),
  ];
  if (publisherKeyPair !== undefined) {
    const pubDer = publisherKeyPair.publicKey.export({
      type: 'spki',
      format: 'der',
    });
    headerParts.push(
      encodeProofField(
        2,
        pubDer,
        sign('sha256', signedPayload, publisherKeyPair.privateKey),
      ),
    );
  }
  headerParts.push(encodeBytesField(10000, signedHeaderData));
  return wrapCrx3(Buffer.concat(headerParts), zipBytes);
}

interface CustomZipEntry {
  readonly name: string;
  readonly data: Buffer;
  readonly useDeflate?: boolean;
  readonly trailingDeflateBytes?: Buffer;
  readonly useDataDescriptor?: boolean;
  readonly signedDataDescriptor?: boolean;
  readonly corruptDataDescriptor?: boolean;
  readonly versionMadeBy?: number;
  readonly externalAttrs?: number;
  readonly flags?: number;
  readonly localFlags?: number;
  readonly localMethod?: number;
  readonly localName?: string;
  readonly localCrc?: number;
  readonly localCompSize?: number;
  readonly localExtra?: Buffer;
  readonly cdExtra?: Buffer;
  readonly cdComment?: Buffer;
  readonly cdDiskStart?: number;
  readonly cdCompSize?: number;
  readonly cdLocalOffset?: number;
  readonly omitLocal?: boolean;
}

interface CustomZipOptions {
  readonly leadingLocalGap?: Buffer;
  readonly gapBetweenLocalEntries?: Buffer;
  readonly trailingLocalGap?: Buffer;
  readonly trailingCdBytes?: Buffer;
  readonly betweenCdAndEocd?: Buffer;
  readonly eocdComment?: Buffer;
  readonly eocdDiskNumber?: number;
  readonly eocdCentralDisk?: number;
  readonly eocdEntriesOnDisk?: number;
  readonly eocdEntryCount?: number;
  readonly eocdCentralSize?: number;
  readonly eocdCentralOffset?: number;
}

function buildCustomZip(
  entries: readonly CustomZipEntry[],
  options: CustomZipOptions = {},
): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  if (options.leadingLocalGap !== undefined) {
    localParts.push(options.leadingLocalGap);
    offset += options.leadingLocalGap.length;
  }

  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (entry === undefined) continue;
    if (
      index > 0 &&
      entry.omitLocal !== true &&
      options.gapBetweenLocalEntries !== undefined
    ) {
      localParts.push(options.gapBetweenLocalEntries);
      offset += options.gapBetweenLocalEntries.length;
    }

    const useDeflate = entry.useDeflate ?? false;
    const compressed = useDeflate ? deflateRawSync(entry.data) : entry.data;
    const payload =
      entry.trailingDeflateBytes !== undefined
        ? Buffer.concat([compressed, entry.trailingDeflateBytes])
        : compressed;
    const method = useDeflate ? 8 : 0;
    const checksum = crc32(entry.data);
    const defaultFlags = entry.useDataDescriptor === true ? 0x0808 : 0x0800;
    const flags = entry.flags ?? defaultFlags;
    const localFlags = entry.localFlags ?? flags;
    const cdNameBytes = Buffer.from(entry.name, 'utf8');
    const localNameBytes = Buffer.from(entry.localName ?? entry.name, 'utf8');
    const localExtra = entry.localExtra ?? Buffer.alloc(0);
    const cdExtra = entry.cdExtra ?? Buffer.alloc(0);
    const cdComment = entry.cdComment ?? Buffer.alloc(0);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(entry.versionMadeBy ?? 0x0314, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x0021, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(entry.cdCompSize ?? payload.length, 20);
    centralHeader.writeUInt32LE(entry.data.length, 24);
    centralHeader.writeUInt16LE(cdNameBytes.length, 28);
    centralHeader.writeUInt16LE(cdExtra.length, 30);
    centralHeader.writeUInt16LE(cdComment.length, 32);
    centralHeader.writeUInt16LE(entry.cdDiskStart ?? 0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(
      entry.externalAttrs ?? (0o100644 << 16) >>> 0,
      38,
    );
    centralHeader.writeUInt32LE(entry.cdLocalOffset ?? offset, 42);
    centralParts.push(centralHeader, cdNameBytes, cdExtra, cdComment);

    if (entry.omitLocal === true) continue;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(localFlags, 6);
    localHeader.writeUInt16LE(entry.localMethod ?? method, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0x0021, 12);
    const lfhCrc =
      entry.localCrc ?? (entry.useDataDescriptor === true ? 0 : checksum);
    const lfhComp =
      entry.localCompSize ??
      (entry.useDataDescriptor === true ? 0 : payload.length);
    const lfhUncomp = entry.useDataDescriptor === true ? 0 : entry.data.length;
    localHeader.writeUInt32LE(lfhCrc, 14);
    localHeader.writeUInt32LE(lfhComp, 18);
    localHeader.writeUInt32LE(lfhUncomp, 22);
    localHeader.writeUInt16LE(localNameBytes.length, 26);
    localHeader.writeUInt16LE(localExtra.length, 28);

    const entryParts: Buffer[] = [
      localHeader,
      localNameBytes,
      localExtra,
      payload,
    ];
    if (entry.useDataDescriptor === true) {
      const ddCrc =
        entry.corruptDataDescriptor === true ? checksum ^ 1 : checksum;
      const dd =
        entry.signedDataDescriptor === false
          ? Buffer.alloc(12)
          : Buffer.alloc(16);
      if (entry.signedDataDescriptor === false) {
        dd.writeUInt32LE(ddCrc, 0);
        dd.writeUInt32LE(payload.length, 4);
        dd.writeUInt32LE(entry.data.length, 8);
      } else {
        dd.writeUInt32LE(0x08074b50, 0);
        dd.writeUInt32LE(ddCrc, 4);
        dd.writeUInt32LE(payload.length, 8);
        dd.writeUInt32LE(entry.data.length, 12);
      }
      entryParts.push(dd);
    }
    for (const part of entryParts) {
      localParts.push(part);
      offset += part.length;
    }
  }

  if (options.trailingLocalGap !== undefined) {
    localParts.push(options.trailingLocalGap);
    offset += options.trailingLocalGap.length;
  }
  if (options.trailingCdBytes !== undefined) {
    centralParts.push(options.trailingCdBytes);
  }
  const centralDirectory = Buffer.concat(centralParts);
  const betweenCdAndEocd = options.betweenCdAndEocd ?? Buffer.alloc(0);
  const eocdComment = options.eocdComment ?? Buffer.alloc(0);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(options.eocdDiskNumber ?? 0, 4);
  eocd.writeUInt16LE(options.eocdCentralDisk ?? 0, 6);
  eocd.writeUInt16LE(options.eocdEntriesOnDisk ?? entries.length, 8);
  eocd.writeUInt16LE(options.eocdEntryCount ?? entries.length, 10);
  eocd.writeUInt32LE(options.eocdCentralSize ?? centralDirectory.length, 12);
  eocd.writeUInt32LE(options.eocdCentralOffset ?? offset, 16);
  eocd.writeUInt16LE(eocdComment.length, 20);

  return Buffer.concat([
    ...localParts,
    centralDirectory,
    betweenCdAndEocd,
    eocd,
    eocdComment,
  ]);
}

function buildHiddenZip64Blob(zip64EocdOffset: bigint): Buffer {
  const zip64Eocd = Buffer.alloc(56);
  zip64Eocd.writeUInt32LE(0x06064b50, 0);
  const zip64Locator = Buffer.alloc(20);
  zip64Locator.writeUInt32LE(0x07064b50, 0);
  zip64Locator.writeBigUInt64LE(zip64EocdOffset, 8);
  return Buffer.concat([zip64Eocd, zip64Locator]);
}

function extractWorkflowJob(yaml: string, jobName: string): string {
  const jobHeaderRe = new RegExp(`^  ${jobName}:\\s*$`, 'mu');
  const startMatch = jobHeaderRe.exec(yaml);
  assert.ok(startMatch, `Missing job ${jobName} in workflow`);
  const rest = yaml.slice(startMatch.index);
  const nextJobMatch = /\n {2}[A-Za-z0-9_-]+:\s*$/mu.exec(rest.slice(1));
  return nextJobMatch === null ? rest : rest.slice(0, nextJobMatch.index + 1);
}

void describe('deterministic extension build and strict CRX3 verification', () => {
  void it('keeps production, community and local keys distinct', () => {
    const ids = new Set([
      extensionId(productionTarget.key),
      extensionId(communityKey),
      extensionId(localKey),
    ]);
    assert.equal(ids.size, 3);
    assert.equal(
      customTarget('https://mcp.example.com', communityKey).serverOrigin,
      'https://mcp.example.com',
    );
    assert.equal(
      customTarget(localLoopbackOrigin, localKey).serverOrigin,
      localLoopbackOrigin,
    );
    assert.throws(
      customTarget.bind(undefined, 'http://127.0.0.1:9999', localKey),
      /exact/u,
    );
    assert.throws(
      customTarget.bind(undefined, 'http://example.com', communityKey),
    );
  });

  void it('produces byte-for-byte identical store ZIPs and checksums across two builds', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'ventrilo-det-build-'));
    try {
      const outA = path.join(root, 'a');
      const outB = path.join(root, 'b');
      const zipA = path.join(root, 'a.zip');
      const zipB = path.join(root, 'b.zip');
      const sumsA = path.join(root, 'a.sums');
      const sumsB = path.join(root, 'b.sums');

      await buildExtension({
        target: productionTarget,
        output: outA,
        skipMonitor: true,
        storeZip: zipA,
        checksums: sumsA,
      });
      await buildExtension({
        target: productionTarget,
        output: outB,
        skipMonitor: true,
        storeZip: zipB,
        checksums: sumsB,
      });

      assert.deepEqual(await readFile(zipA), await readFile(zipB));
      assert.equal(
        await readFile(sumsA, 'utf8'),
        await readFile(sumsB, 'utf8'),
      );
      const entries = readZipStrict(await readFile(zipA));
      for (const name of ['LICENSE', 'NOTICE']) {
        assert.deepEqual(entries.get(name), await readFile(name));
      }
      const notices = entries.get('THIRD_PARTY_NOTICES.txt')?.toString('utf8');
      assert.ok(notices?.includes('Copyright 2024 Mozilla Foundation'));
      for (const dep of ['pdfjs-dist', 'zod']) {
        const license = await readFile(`node_modules/${dep}/LICENSE`, 'utf8');
        assert.ok(notices?.includes(license));
      }
      assert.ok(
        entries
          .get('dom-capture/pdf.js')
          ?.includes('Copyright 2024 Mozilla Foundation'),
      );
      const storeManifestBytes = entries.get('manifest.json');
      assert.ok(storeManifestBytes);
      const parsedManifest = z
        .looseObject({
          key: z.unknown().optional(),
          permissions: z.array(z.string()),
          optional_permissions: z.array(z.string()).optional(),
        })
        .parse(JSON.parse(storeManifestBytes.toString('utf8')));
      assert.equal(parsedManifest.key, undefined);
      assert.equal(
        parsedManifest.permissions.includes('nativeMessaging'),
        false,
      );
      assert.deepEqual(parsedManifest.optional_permissions, [
        'nativeMessaging',
      ]);
      assert.ok(entries.has('local-cli.html'));
      assert.ok(entries.has('local-cli.js'));
      assert.ok(entries.has('local-cli.css'));

      // Unpacked local CLI build keeps nativeMessaging default-on in required permissions.
      const outLocal = path.join(root, 'local');
      await buildExtension({
        target: localTarget,
        output: outLocal,
        label: 'Local',
        skipMonitor: true,
      });
      const localManifest = z
        .looseObject({
          permissions: z.array(z.string()),
          optional_permissions: z.array(z.string()).optional(),
        })
        .parse(
          JSON.parse(
            await readFile(path.join(outLocal, 'manifest.json'), 'utf8'),
          ),
        );
      assert.equal(localManifest.permissions.includes('nativeMessaging'), true);
      assert.equal(localManifest.optional_permissions, undefined);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  void it('verifies valid CRX3 envelopes and fails closed on tampering or missing proofs', () => {
    const itemKeyPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const publisherKeyPair = generateKeyPairSync('rsa', {
      modulusLength: 2048,
    });
    const itemKeyB64 = itemKeyPair.publicKey
      .export({ type: 'spki', format: 'der' })
      .toString('base64');
    const publisherHash = createHash('sha256')
      .update(
        publisherKeyPair.publicKey.export({ type: 'spki', format: 'der' }),
      )
      .digest('hex');
    const opts = {
      expectedItemKey: itemKeyB64,
      publisherKeyHashes: new Set([publisherHash]),
    };

    const baseManifest = {
      manifest_version: 3,
      name: 'Ventrilo Test',
      version: '1.0.5',
      permissions: ['tabs'],
    };
    const expectedZip = buildDeterministicZip([
      {
        name: 'manifest.json',
        data: Buffer.from(JSON.stringify(baseManifest, null, 2)),
      },
      { name: 'service-worker.js', data: Buffer.from('console.log(1);') },
    ]);

    const cwsManifest = { ...baseManifest, update_url: cwsExpectedUpdateUrl };
    const validStorePayloadZip = buildDeterministicZip([
      {
        name: '_metadata/verified_contents.json',
        data: Buffer.from('{}'),
      },
      { name: 'manifest.json', data: Buffer.from(JSON.stringify(cwsManifest)) },
      { name: 'service-worker.js', data: Buffer.from('console.log(1);') },
    ]);

    const validCrx = buildSyntheticCrx3(
      validStorePayloadZip,
      itemKeyPair,
      publisherKeyPair,
    );
    const verified = verifyCrxAgainstZip(validCrx, expectedZip, opts);
    assert.equal(verified.version, '1.0.5');
    assert.equal(verified.matchedFiles, 2);
    assert.deepEqual(verified.reservedMetadataFiles, [
      '_metadata/verified_contents.json',
    ]);

    const noPubCrx = buildSyntheticCrx3(validStorePayloadZip, itemKeyPair);
    assert.throws(
      verifyCrxAgainstZip.bind(undefined, noPubCrx, expectedZip, opts),
      /publisher proof/u,
    );

    const tamperedSigCrx = Buffer.from(validCrx);
    tamperedSigCrx[tamperedSigCrx.length - 1] =
      (tamperedSigCrx[tamperedSigCrx.length - 1] ?? 0) ^ 0xff;
    assert.throws(
      verifyCrxAgainstZip.bind(undefined, tamperedSigCrx, expectedZip, opts),
      /Invalid CRX3 signature/u,
    );

    const smuggledManifestZip = buildDeterministicZip([
      {
        name: 'manifest.json',
        data: Buffer.from(
          JSON.stringify({
            ...cwsManifest,
            web_accessible_resources: [
              { resources: ['*'], matches: ['<all_urls>'] },
            ],
          }),
        ),
      },
      { name: 'service-worker.js', data: Buffer.from('console.log(1);') },
    ]);
    assert.throws(
      verifyCrxAgainstZip.bind(
        undefined,
        buildSyntheticCrx3(smuggledManifestZip, itemKeyPair, publisherKeyPair),
        expectedZip,
        opts,
      ),
      /manifest\.json differs/u,
    );

    const badUpdateUrlZip = buildDeterministicZip([
      {
        name: 'manifest.json',
        data: Buffer.from(
          JSON.stringify({
            ...baseManifest,
            update_url: 'https://evil.example/crx',
          }),
        ),
      },
      { name: 'service-worker.js', data: Buffer.from('console.log(1);') },
    ]);
    assert.throws(
      verifyCrxAgainstZip.bind(
        undefined,
        buildSyntheticCrx3(badUpdateUrlZip, itemKeyPair, publisherKeyPair),
        expectedZip,
        opts,
      ),
      /update_url/u,
    );

    const extraFileZip = buildDeterministicZip([
      { name: 'manifest.json', data: Buffer.from(JSON.stringify(cwsManifest)) },
      { name: 'service-worker.js', data: Buffer.from('console.log(1);') },
      { name: 'injected.wasm', data: Buffer.from([0, 1, 2]) },
    ]);
    assert.throws(
      verifyCrxAgainstZip.bind(
        undefined,
        buildSyntheticCrx3(extraFileZip, itemKeyPair, publisherKeyPair),
        expectedZip,
        opts,
      ),
      /Unexpected extra file/u,
    );

    const modifiedJsZip = buildDeterministicZip([
      { name: 'manifest.json', data: Buffer.from(JSON.stringify(cwsManifest)) },
      { name: 'service-worker.js', data: Buffer.from('console.log(2);') },
    ]);
    assert.throws(
      verifyCrxAgainstZip.bind(
        undefined,
        buildSyntheticCrx3(modifiedJsZip, itemKeyPair, publisherKeyPair),
        expectedZip,
        opts,
      ),
      /SHA-256 mismatch/u,
    );

    assert.throws(
      buildDeterministicZip.bind(undefined, [
        { name: '../escape.js', data: Buffer.from('x') },
      ]),
      /Path traversal/u,
    );
    assert.throws(
      buildDeterministicZip.bind(undefined, [
        { name: 'dir//file.js', data: Buffer.from('x') },
      ]),
      /Empty path segment/u,
    );
    assert.throws(
      buildDeterministicZip.bind(undefined, [
        { name: 'File.js', data: Buffer.from('a') },
        { name: 'file.js', data: Buffer.from('b') },
      ]),
      /case-colliding/u,
    );
  });

  void it('excludes target.serverOrigin from all content_scripts entries for default-port and explicit-port origins', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'ventrilo-cs-exclude-'));
    const manifestSchema = z.looseObject({
      content_scripts: z.array(
        z.looseObject({
          matches: z.array(z.string()),
          exclude_matches: z.array(z.string()).optional(),
          exclude_globs: z.array(z.string()).optional(),
        }),
      ),
    });
    try {
      const cases: readonly {
        readonly name: string;
        readonly target: typeof productionTarget;
        readonly excludeMatches: readonly string[] | undefined;
        readonly excludeGlobs: readonly string[] | undefined;
      }[] = [
        {
          name: 'prod',
          target: productionTarget,
          excludeMatches: [
            'https://mcp.ventrilo.ai/*',
            'http://mcp.ventrilo.ai/*',
          ],
          excludeGlobs: undefined,
        },
        {
          name: 'local',
          target: localTarget,
          excludeMatches: undefined,
          excludeGlobs: ['http://127.0.0.1:47821/*'],
        },
        {
          name: 'onboarding',
          target: onboardingTarget,
          excludeMatches: undefined,
          excludeGlobs: ['https://onboarding.example.org:18787/*'],
        },
      ];
      for (const testCase of cases) {
        const outDir = path.join(root, testCase.name);
        await buildExtension({
          target: testCase.target,
          output: outDir,
          skipMonitor: true,
        });
        const manifest = manifestSchema.parse(
          JSON.parse(
            await readFile(path.join(outDir, 'manifest.json'), 'utf8'),
          ),
        );
        assert.equal(manifest.content_scripts.length, 2);
        for (const entry of manifest.content_scripts) {
          assert.deepEqual(entry.exclude_matches, testCase.excludeMatches);
          assert.deepEqual(entry.exclude_globs, testCase.excludeGlobs);
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  void it('fails closed on symlinks inside --installed-dir while accepting a symlinked root directory', async () => {
    if (process.platform === 'win32') return;
    const root = await mkdtemp(path.join(tmpdir(), 'ventrilo-cws-symlink-'));
    try {
      const baseManifest = {
        manifest_version: 3,
        name: 'Ventrilo Test',
        version: '1.0.5',
        permissions: ['tabs'],
      };
      const expectedZipPath = path.join(root, 'expected.zip');
      await writeFile(
        expectedZipPath,
        buildDeterministicZip([
          {
            name: 'manifest.json',
            data: Buffer.from(JSON.stringify(baseManifest, null, 2)),
          },
          { name: 'service-worker.js', data: Buffer.from('console.log(1);') },
        ]),
      );

      const installedDir = path.join(root, 'installed');
      await mkdir(installedDir, { recursive: true });
      await writeFile(
        path.join(installedDir, 'manifest.json'),
        JSON.stringify({ ...baseManifest, update_url: cwsExpectedUpdateUrl }),
        'utf8',
      );
      await writeFile(
        path.join(installedDir, 'service-worker.js'),
        'console.log(1);',
        'utf8',
      );

      const rootLink = path.join(root, 'installed-link');
      await symlink(installedDir, rootLink);
      await runVerifyCwsCli([
        '--expected-zip',
        expectedZipPath,
        '--installed-dir',
        rootLink,
      ]);

      await symlink(
        path.join(installedDir, 'manifest.json'),
        path.join(installedDir, 'extra-link.js'),
      );
      await assert.rejects(
        runVerifyCwsCli([
          '--expected-zip',
          expectedZipPath,
          '--installed-dir',
          installedDir,
        ]),
        /Refusing symbolic link/u,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  void it('accepts streaming CWS data descriptors, empty deflated directories, benign timestamp extras, and literal PK0607 bytes inside a valid CD entry', () => {
    const benignExtra = Buffer.from([
      0x55, 0x54, 0x05, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00,
    ]);
    // Put literal 0x07064b50 bytes inside a benign CD extra field positioned at
    // eocdOffset - 20 so a valid non-ZIP64 archive is never falsely rejected.
    const extraWithSigBytes = Buffer.alloc(24);
    extraWithSigBytes.writeUInt16LE(0x5455, 0);
    extraWithSigBytes.writeUInt16LE(20, 2);
    extraWithSigBytes.writeUInt32LE(0x07064b50, 4);

    const zip = buildCustomZip([
      {
        name: '_metadata/',
        data: Buffer.alloc(0),
        useDeflate: true,
        useDataDescriptor: true,
        signedDataDescriptor: true,
        versionMadeBy: 0x0014,
        externalAttrs: 0x10,
      },
      {
        name: '_metadata/verified_contents.json',
        data: Buffer.from('{"ok":true}'),
        useDeflate: true,
        useDataDescriptor: true,
        signedDataDescriptor: true,
        localExtra: benignExtra,
        cdExtra: benignExtra,
      },
      {
        name: 'unsigned-dd.txt',
        data: Buffer.from('hello world'),
        useDeflate: false,
        useDataDescriptor: true,
        signedDataDescriptor: false,
        cdExtra: extraWithSigBytes,
      },
    ]);
    const parsed = readZipStrict(zip);
    assert.equal(parsed.size, 2);
    assert.equal(
      parsed.get('_metadata/verified_contents.json')?.toString('utf8'),
      '{"ok":true}',
    );
    assert.equal(
      parsed.get('unsigned-dd.txt')?.toString('utf8'),
      'hello world',
    );
  });

  void it('rejects adversarial ZIP parser differentials, ZIP64 shadowing, trailing DEFLATE bytes, empty segments, and Unix/macOS symlinks', () => {
    const base: CustomZipEntry = { name: 'a.txt', data: Buffer.from('hello') };
    const zip64Locator = Buffer.alloc(20);
    zip64Locator.writeUInt32LE(0x07064b50, 0);
    const zip64Extra = Buffer.from([0x01, 0x00, 0x00, 0x00]);
    const unicodePathExtra = Buffer.from([0x75, 0x70, 0x00, 0x00]);
    const symlinkAttrs = (0o120777 << 16) >>> 0;

    // Embedded valid LFH inside entry 1's stored payload to exercise overlap detection.
    const nestedPayload = buildCustomZip([
      { name: 'inner.txt', data: Buffer.from('hi') },
    ]);
    const innerLocalLen = 30 + Buffer.byteLength('inner.txt') + 2;
    const outerPayload = nestedPayload.subarray(0, innerLocalLen);
    const overlappingZip = buildCustomZip([
      { name: 'outer.bin', data: outerPayload },
      {
        name: 'inner.txt',
        data: Buffer.from('hi'),
        omitLocal: true,
        cdLocalOffset: 30 + Buffer.byteLength('outer.bin'),
      },
    ]);

    // Hidden ZIP64 EOCD + locator smuggled inside an uncompressed payload within trailing 64 KiB.
    const smuggledName = '_metadata/verified_contents.json';
    const smuggledZip = buildCustomZip([
      {
        name: smuggledName,
        data: buildHiddenZip64Blob(
          BigInt(30 + Buffer.byteLength(smuggledName)),
        ),
      },
    ]);

    const cases: readonly {
      readonly label: string;
      readonly zip: Buffer;
      readonly pattern: RegExp;
    }[] = [
      {
        label: 'ZIP64 locator between CD and EOCD',
        zip: buildCustomZip([base], { betweenCdAndEocd: zip64Locator }),
        pattern: /ZIP64/u,
      },
      {
        label: 'hidden ZIP64 EOCD + locator inside uncompressed payload',
        zip: smuggledZip,
        pattern: /ZIP64 end-of-central-directory locator/u,
      },
      {
        label: 'non-ZIP64 gap between CD and EOCD',
        zip: buildCustomZip([base], { betweenCdAndEocd: Buffer.alloc(16) }),
        pattern: /central directory bounds/u,
      },
      {
        label: 'ZIP64 entryCount sentinel',
        zip: buildCustomZip([base], { eocdEntryCount: 0xffff }),
        pattern: /ZIP64/u,
      },
      {
        label: 'ZIP64 centralSize sentinel',
        zip: buildCustomZip([base], { eocdCentralSize: 0xffffffff }),
        pattern: /ZIP64/u,
      },
      {
        label: 'ZIP64 centralOffset sentinel',
        zip: buildCustomZip([base], { eocdCentralOffset: 0xffffffff }),
        pattern: /ZIP64/u,
      },
      {
        label: 'ZIP64 CDH compSize sentinel',
        zip: buildCustomZip([{ ...base, cdCompSize: 0xffffffff }]),
        pattern: /ZIP64/u,
      },
      {
        label: 'ZIP64 LFH compSize sentinel',
        zip: buildCustomZip([{ ...base, localCompSize: 0xffffffff }]),
        pattern: /ZIP64/u,
      },
      {
        label: 'ZIP64 CDH extra field 0x0001',
        zip: buildCustomZip([{ ...base, cdExtra: zip64Extra }]),
        pattern: /ZIP64 extra field/u,
      },
      {
        label: 'ZIP64 LFH extra field 0x0001',
        zip: buildCustomZip([{ ...base, localExtra: zip64Extra }]),
        pattern: /ZIP64 extra field/u,
      },
      {
        label: 'Info-ZIP Unicode Path extra field 0x7075',
        zip: buildCustomZip([{ ...base, cdExtra: unicodePathExtra }]),
        pattern: /0x7075/u,
      },
      {
        label: 'archive comment',
        zip: buildCustomZip([base], { eocdComment: Buffer.from('hi') }),
        pattern: /archive comments/u,
      },
      {
        label: 'multi-disk EOCD diskNumber',
        zip: buildCustomZip([base], { eocdDiskNumber: 1 }),
        pattern: /Multi-disk/u,
      },
      {
        label: 'multi-disk EOCD centralDisk',
        zip: buildCustomZip([base], { eocdCentralDisk: 1 }),
        pattern: /Multi-disk/u,
      },
      {
        label: 'EOCD disk entry count mismatch',
        zip: buildCustomZip([base], { eocdEntriesOnDisk: 0 }),
        pattern: /disk entry count mismatch/u,
      },
      {
        label: 'multi-disk CDH diskStart',
        zip: buildCustomZip([{ ...base, cdDiskStart: 1 }]),
        pattern: /Multi-disk/u,
      },
      {
        label: 'CDH entry comment',
        zip: buildCustomZip([{ ...base, cdComment: Buffer.from('note') }]),
        pattern: /entry comments/u,
      },
      {
        label: 'encrypted entry flag',
        zip: buildCustomZip([{ ...base, flags: 0x0801, localFlags: 0x0801 }]),
        pattern: /Encrypted ZIP entry/u,
      },
      {
        label: 'unsupported general purpose flag',
        zip: buildCustomZip([{ ...base, flags: 0x0820, localFlags: 0x0820 }]),
        pattern: /Unsupported ZIP general purpose flags/u,
      },
      {
        label: 'trailing central directory bytes',
        zip: buildCustomZip([base], { trailingCdBytes: Buffer.alloc(8) }),
        pattern: /trailing data/u,
      },
      {
        label: 'LFH-vs-CDH filename mismatch',
        zip: buildCustomZip([{ ...base, localName: 'b.txt' }]),
        pattern: /filename mismatch/u,
      },
      {
        label: 'LFH-vs-CDH flags mismatch',
        zip: buildCustomZip([{ ...base, localFlags: 0x0000 }]),
        pattern: /flags mismatch/u,
      },
      {
        label: 'LFH-vs-CDH compression method mismatch',
        zip: buildCustomZip([{ ...base, localMethod: 8 }]),
        pattern: /compression method mismatch/u,
      },
      {
        label: 'LFH-vs-CDH CRC mismatch',
        zip: buildCustomZip([{ ...base, localCrc: 0x12345678 }]),
        pattern: /metadata mismatch/u,
      },
      {
        label: 'corrupt data descriptor',
        zip: buildCustomZip([
          { ...base, useDataDescriptor: true, corruptDataDescriptor: true },
        ]),
        pattern: /data descriptor/u,
      },
      {
        label: 'trailing compressed bytes after DEFLATE Z_STREAM_END',
        zip: buildCustomZip([
          {
            ...base,
            useDeflate: true,
            trailingDeflateBytes: Buffer.from('SMUGGLED'),
          },
        ]),
        pattern: /Trailing compressed bytes after DEFLATE/u,
      },
      {
        label: 'unreferenced leading gap',
        zip: buildCustomZip([base], { leadingLocalGap: Buffer.from('JUNK') }),
        pattern: /Unreferenced data gap/u,
      },
      {
        label: 'unreferenced gap between local entries',
        zip: buildCustomZip(
          [
            { name: 'a.txt', data: Buffer.from('1') },
            { name: 'b.txt', data: Buffer.from('2') },
          ],
          { gapBetweenLocalEntries: Buffer.from('HIDDEN') },
        ),
        pattern: /Unreferenced data gap/u,
      },
      {
        label: 'unreferenced trailing gap before CD',
        zip: buildCustomZip([base], { trailingLocalGap: Buffer.from('TAIL') }),
        pattern: /Unreferenced data gap/u,
      },
      {
        label: 'overlapping local entries',
        zip: overlappingZip,
        pattern: /Overlapping ZIP local file entries/u,
      },
      {
        label: 'empty path segment dir//file.js',
        zip: buildCustomZip([{ name: 'dir//file.js', data: Buffer.from('x') }]),
        pattern: /Empty path segment/u,
      },
      {
        label: 'Unix symlink (hostOs=3)',
        zip: buildCustomZip([
          {
            name: 'link.js',
            data: Buffer.from('/etc/passwd'),
            versionMadeBy: (3 << 8) | 20,
            externalAttrs: symlinkAttrs,
          },
        ]),
        pattern: /Symlink entry rejected/u,
      },
      {
        label: 'macOS symlink (hostOs=19)',
        zip: buildCustomZip([
          {
            name: 'mac-link.js',
            data: Buffer.from('/etc/passwd'),
            versionMadeBy: (19 << 8) | 20,
            externalAttrs: symlinkAttrs,
          },
        ]),
        pattern: /Symlink entry rejected/u,
      },
      {
        label: 'Unix special file FIFO',
        zip: buildCustomZip([
          {
            name: 'pipe.js',
            data: Buffer.alloc(0),
            versionMadeBy: (3 << 8) | 20,
            externalAttrs: (0o010644 << 16) >>> 0,
          },
        ]),
        pattern: /special file/u,
      },
      {
        label: 'directory entry with non-zero uncompressed size',
        zip: buildCustomZip([
          {
            name: 'dir/',
            data: Buffer.from('not empty'),
            versionMadeBy: (3 << 8) | 20,
            externalAttrs: (0o040755 << 16) >>> 0,
          },
        ]),
        pattern: /zero uncompressed size/u,
      },
      {
        label: 'empty path segment in directory entry dir//',
        zip: buildCustomZip([
          {
            name: 'dir//',
            data: Buffer.alloc(0),
            versionMadeBy: (3 << 8) | 20,
            externalAttrs: (0o040755 << 16) >>> 0,
          },
        ]),
        pattern: /Empty path segment/u,
      },
      {
        label: 'truncated CDH extra field header',
        zip: buildCustomZip([{ ...base, cdExtra: Buffer.from([0x55, 0x54]) }]),
        pattern: /Truncated ZIP extra field for/u,
      },
      {
        label: 'truncated LFH extra field payload',
        zip: buildCustomZip([
          {
            ...base,
            localExtra: Buffer.from([0x55, 0x54, 0x08, 0x00, 0x01, 0x02]),
          },
        ]),
        pattern: /Truncated ZIP extra field payload/u,
      },
      {
        label: 'non-directory Unix mode on directory entry dir/',
        zip: buildCustomZip([
          {
            name: 'dir/',
            data: Buffer.alloc(0),
            versionMadeBy: (3 << 8) | 20,
            externalAttrs: (0o100644 << 16) >>> 0,
          },
        ]),
        pattern: /Non-directory mode on ZIP directory entry/u,
      },
      {
        label: 'mismatched LFH metadata with bit-3 data descriptor',
        zip: buildCustomZip([
          { ...base, useDataDescriptor: true, localCrc: 0x12345678 },
        ]),
        pattern: /metadata mismatch/u,
      },
      {
        label: 'partially zeroed LFH metadata with bit-3 data descriptor',
        zip: buildCustomZip([
          { ...base, useDataDescriptor: true, localCrc: crc32(base.data) },
        ]),
        pattern: /metadata mismatch/u,
      },
    ];

    for (const testCase of cases) {
      assert.throws(
        readZipStrict.bind(undefined, testCase.zip),
        testCase.pattern,
        `Expected readZipStrict to reject: ${testCase.label}`,
      );
    }
  });

  void it('enforces the 64 KiB tail scan boundary and huge uint64 offsets in assertNoHiddenZip64Locator', () => {
    const containerLen = 70_000;
    const tailBoundary = containerLen - 65_577;
    const makeZip64Container = (
      locatorOffset: number,
      relativeOffset: bigint,
    ): Buffer => {
      const container = Buffer.alloc(containerLen);
      container.writeUInt32LE(0x06064b50, 0);
      container.writeUInt32LE(0x07064b50, locatorOffset);
      container.writeBigUInt64LE(relativeOffset, locatorOffset + 8);
      return container;
    };

    // Locator right at the exact tail-window start pointing to a valid ZIP64 EOCD is rejected.
    assert.throws(
      assertNoHiddenZip64Locator.bind(
        undefined,
        makeZip64Container(tailBoundary, 0n),
      ),
      /ZIP64 end-of-central-directory locator/u,
    );

    // Locator 1 byte before the 64 KiB tail window is outside the scan window.
    assert.doesNotThrow(
      assertNoHiddenZip64Locator.bind(
        undefined,
        makeZip64Container(tailBoundary - 1, 0n),
      ),
    );

    // Literal PK\x06\x07 in the tail window with max uint64 relativeOffset does not throw RangeError.
    assert.doesNotThrow(
      assertNoHiddenZip64Locator.bind(
        undefined,
        makeZip64Container(tailBoundary, 0xffffffffffffffffn),
      ),
    );
  });

  void it('enforces CRX3 header EOCD/ZIP64 guards, 32-bit Protobuf tags, 64-bit unknown varint forward-compat, duplicate-field rejection, and RSA/EC key-type checks', () => {
    const itemRsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pubEc = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pubRsa = generateKeyPairSync('rsa', { modulusLength: 2048 });

    const itemPubDer = itemRsa.publicKey.export({
      type: 'spki',
      format: 'der',
    });
    const pubEcDer = pubEc.publicKey.export({ type: 'spki', format: 'der' });
    const pubRsaDer = pubRsa.publicKey.export({ type: 'spki', format: 'der' });
    const pubEcHash = createHash('sha256').update(pubEcDer).digest('hex');
    const pubRsaHash = createHash('sha256').update(pubRsaDer).digest('hex');
    const crxIdBytes = createHash('sha256')
      .update(itemPubDer)
      .digest()
      .subarray(0, 16);
    const zipBytes = buildDeterministicZip([
      { name: 'manifest.json', data: Buffer.from('{"version":"1.0.5"}') },
    ]);

    const opts = {
      expectedItemKey: itemPubDer.toString('base64'),
      publisherKeyHashes: new Set([pubEcHash, pubRsaHash]),
    };

    // Valid RSA item proof (field 2) + ECDSA publisher proof (field 3) +
    // forward-compatible 10-byte negative (-1 = 0xffffffffffffffff) & uint64 unknown fields.
    const benignSignedHeader = Buffer.concat([
      encodeBytesField(1, crxIdBytes),
      encodeVarintField(99, 0xffffffffffffffffn),
    ]);
    const validSignedPayload = buildCrx3SignedPayload(
      benignSignedHeader,
      zipBytes,
    );
    const itemProof = encodeProofField(
      2,
      itemPubDer,
      sign('sha256', validSignedPayload, itemRsa.privateKey),
    );
    const ecPubProof = encodeProofField(
      3,
      pubEcDer,
      sign('sha256', validSignedPayload, pubEc.privateKey),
    );
    const validHeader = Buffer.concat([
      itemProof,
      ecPubProof,
      encodeVarintField(98, 0xffffffffffffffffn),
      encodeBytesField(10000, benignSignedHeader),
    ]);
    const env = verifyCrx3Envelope(wrapCrx3(validHeader, zipBytes), opts);
    assert.equal(env.publisherProofHash, pubEcHash);

    // Forward-compatible unknown wire types 1 (fixed64) and 5 (fixed32) accepted.
    const unknownFixed64 = Buffer.concat([
      encodeVarint((96 << 3) | 1),
      Buffer.alloc(8, 0x11),
    ]);
    const unknownFixed32 = Buffer.concat([
      encodeVarint((95 << 3) | 5),
      Buffer.alloc(4, 0x22),
    ]);
    const fixedForwardCompatEnv = verifyCrx3Envelope(
      wrapCrx3(
        Buffer.concat([validHeader, unknownFixed64, unknownFixed32]),
        zipBytes,
      ),
      opts,
    );
    assert.equal(fixedForwardCompatEnv.publisherProofHash, pubEcHash);

    // Hidden ZIP64 locator with CRX-file-relative offset inside ZIP payload rejected.
    const buildRsaHeader = (payload: Buffer): Buffer =>
      Buffer.concat([
        encodeProofField(
          2,
          itemPubDer,
          sign('sha256', payload, itemRsa.privateKey),
        ),
        encodeProofField(
          2,
          pubRsaDer,
          sign('sha256', payload, pubRsa.privateKey),
        ),
        encodeBytesField(10000, benignSignedHeader),
      ]);
    const rsaBaselineHeader = buildRsaHeader(validSignedPayload);
    const zip64EocdOffsetInCrx =
      12 + rsaBaselineHeader.length + 30 + Buffer.byteLength('payload.bin');
    const smuggledZip64Payload = buildCustomZip([
      {
        name: 'payload.bin',
        data: buildHiddenZip64Blob(BigInt(zip64EocdOffsetInCrx)),
      },
    ]);
    const smuggledCrx = wrapCrx3(
      buildRsaHeader(
        buildCrx3SignedPayload(benignSignedHeader, smuggledZip64Payload),
      ),
      smuggledZip64Payload,
    );
    assert.equal(smuggledCrx.readUInt32LE(zip64EocdOffsetInCrx), 0x06064b50);
    assert.throws(
      verifyCrx3Envelope.bind(undefined, smuggledCrx, opts),
      /ZIP64 end-of-central-directory locator/u,
    );

    const dupCrxIdSigned = Buffer.concat([
      encodeBytesField(1, crxIdBytes),
      encodeBytesField(1, Buffer.alloc(16, 0xaa)),
    ]);
    const dupCrxIdPayload = buildCrx3SignedPayload(dupCrxIdSigned, zipBytes);

    const headerErrorCases: readonly {
      readonly label: string;
      readonly header: Buffer;
      readonly pattern: RegExp;
    }[] = [
      {
        label: 'CVE-2024-0224 forbidden PK\\x05\\x06 in CRX3 header',
        header: Buffer.concat([
          validHeader,
          encodeBytesField(77, Buffer.from([0x50, 0x4b, 0x05, 0x06])),
        ]),
        pattern: /forbidden ZIP end-of-central-directory signature/u,
      },
      {
        label: 'CVE-2024-0224 forbidden PK\\x06\\x07 in CRX3 header',
        header: Buffer.concat([
          validHeader,
          encodeBytesField(77, Buffer.from([0x50, 0x4b, 0x06, 0x07])),
        ]),
        pattern: /forbidden ZIP end-of-central-directory signature/u,
      },
      {
        label: '5-byte Protobuf tag aliasing (>32-bit tag)',
        header: Buffer.concat([
          validHeader,
          encodeVarint((1n << 32n) + BigInt((10000 << 3) | 2)),
          encodeVarint(benignSignedHeader.length),
          benignSignedHeader,
        ]),
        pattern: /varint exceeds 32 bits/u,
      },
      {
        label: 'overlong/invalid 10th-byte wire-type-0 varint',
        header: Buffer.concat([
          validHeader,
          encodeVarint(97 * 8),
          Buffer.from([
            0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x02,
          ]),
        ]),
        pattern: /64-bit varint overflow/u,
      },
      {
        label: 'duplicate CrxFileHeader.signed_header_data',
        header: Buffer.concat([
          validHeader,
          encodeBytesField(10000, benignSignedHeader),
        ]),
        pattern: /Duplicate CRX3 protobuf field.*signed_header_data/u,
      },
      {
        label: 'duplicate SignedData.crx_id',
        header: Buffer.concat([
          encodeProofField(
            2,
            itemPubDer,
            sign('sha256', dupCrxIdPayload, itemRsa.privateKey),
          ),
          encodeBytesField(10000, dupCrxIdSigned),
        ]),
        pattern: /Duplicate CRX3 protobuf field.*crx_id/u,
      },
      {
        label: 'duplicate AsymmetricKeyProof.public_key',
        header: Buffer.concat([
          encodeBytesField(
            2,
            Buffer.concat([
              encodeBytesField(1, itemPubDer),
              encodeBytesField(1, pubRsaDer),
              encodeBytesField(
                2,
                sign('sha256', validSignedPayload, itemRsa.privateKey),
              ),
            ]),
          ),
          encodeBytesField(10000, benignSignedHeader),
        ]),
        pattern: /Duplicate CRX3 protobuf field.*public_key/u,
      },
      {
        label: 'duplicate AsymmetricKeyProof.signature',
        header: Buffer.concat([
          encodeBytesField(
            2,
            Buffer.concat([
              encodeBytesField(1, itemPubDer),
              encodeBytesField(
                2,
                sign('sha256', validSignedPayload, itemRsa.privateKey),
              ),
              encodeBytesField(2, Buffer.from([1, 2, 3])),
            ]),
          ),
          encodeBytesField(10000, benignSignedHeader),
        ]),
        pattern: /Duplicate CRX3 protobuf field.*signature/u,
      },
      {
        label: 'EC key in RSA proof field 2',
        header: Buffer.concat([
          encodeProofField(
            2,
            pubEcDer,
            sign('sha256', validSignedPayload, pubEc.privateKey),
          ),
          itemProof,
          encodeBytesField(10000, benignSignedHeader),
        ]),
        pattern: /key type mismatch: expected rsa, got ec/u,
      },
      {
        label: 'RSA key in EC proof field 3',
        header: Buffer.concat([
          encodeProofField(
            3,
            pubRsaDer,
            sign('sha256', validSignedPayload, pubRsa.privateKey),
          ),
          itemProof,
          encodeBytesField(10000, benignSignedHeader),
        ]),
        pattern: /key type mismatch: expected ec, got rsa/u,
      },
      {
        label: 'truncated fixed64 (wire type 1)',
        header: Buffer.concat([
          validHeader,
          encodeVarint((96 << 3) | 1),
          Buffer.alloc(7),
        ]),
        pattern: /Truncated 64-bit protobuf field/u,
      },
      {
        label: 'truncated fixed32 (wire type 5)',
        header: Buffer.concat([
          validHeader,
          encodeVarint((95 << 3) | 5),
          Buffer.alloc(3),
        ]),
        pattern: /Truncated 32-bit protobuf field/u,
      },
      {
        label: 'unsupported wire type 3',
        header: Buffer.concat([validHeader, encodeVarint((94 << 3) | 3)]),
        pattern: /Unsupported CRX3 protobuf wire type 3/u,
      },
      {
        label: 'fieldNumber === 0',
        header: Buffer.concat([validHeader, encodeVarint(0), encodeVarint(1)]),
        pattern: /Invalid protobuf field number/u,
      },
      {
        label: 'wire-type-2 length > 0x7fffffff',
        header: Buffer.concat([
          validHeader,
          encodeVarint((93 << 3) | 2),
          encodeVarint(0x80000000),
        ]),
        pattern: /exceeds 31-bit cap/u,
      },
      {
        label: 'wire-type confusion on proof field 2',
        header: Buffer.concat([validHeader, encodeVarintField(2, 1)]),
        pattern: /Invalid protobuf wire type for CRX3 proof field 2/u,
      },
      {
        label: 'wire-type confusion on proof field 3',
        header: Buffer.concat([validHeader, encodeVarintField(3, 1)]),
        pattern: /Invalid protobuf wire type for CRX3 proof field 3/u,
      },
      {
        label: 'wire-type confusion on singular field 10000',
        header: Buffer.concat([
          itemProof,
          ecPubProof,
          encodeVarintField(10000, 1),
        ]),
        pattern:
          /Invalid protobuf wire type for CrxFileHeader\.signed_header_data/u,
      },
      {
        label: 'wire-type confusion on singular field 1 (crx_id)',
        header: Buffer.concat([
          itemProof,
          ecPubProof,
          encodeBytesField(10000, encodeVarintField(1, 1)),
        ]),
        pattern: /Invalid protobuf wire type for SignedData\.crx_id/u,
      },
    ];
    for (const testCase of headerErrorCases) {
      assert.throws(
        verifyCrx3Envelope.bind(
          undefined,
          wrapCrx3(testCase.header, zipBytes),
          opts,
        ),
        testCase.pattern,
        `Expected verifyCrx3Envelope to reject: ${testCase.label}`,
      );
    }
  });

  void it('enforces supply-chain security contracts in release-cli.yml, release-extension.yml, and verify-cws.yml', async () => {
    const verifyCws = await readFile(
      '.github/workflows/verify-cws.yml',
      'utf8',
    );
    assert.match(
      verifyCws,
      /\[\[\s*!\s*"\$\{SERVED_VERSION\}"\s*=~\s*\^\[0-9\]\+\(\\\.\[0-9\]\+\)\{1,3\}\$\s*\]\]/u,
    );
    assert.match(
      verifyCws,
      /--source-ref\s+"refs\/tags\/ext-v\$\{SERVED_VERSION\}"/u,
    );
    assert.match(verifyCws, /node scripts\/cws-release-floor\.ts/u);
    assert.match(verifyCws, /--paginate\s+--slurp/u);

    const releaseCli = await readFile(
      '.github/workflows/release-cli.yml',
      'utf8',
    );
    const buildJob = extractWorkflowJob(releaseCli, 'build-and-smoke');
    const publishJob = extractWorkflowJob(releaseCli, 'publish');

    assert.doesNotMatch(buildJob, /^\s+environment:\s*release\b/mu);
    assert.doesNotMatch(buildJob, /^\s+id-token:\s*write\b/mu);
    assert.match(buildJob, /npm pack/u);
    assert.match(buildJob, /smoke-npm-package\.ts\s+--tarball/u);
    assert.match(buildJob, /actions\/upload-artifact@[0-9a-f]{40}/u);
    assert.match(
      buildJob,
      /DIST_TAG="latest"\s+if \[\[ "\$\{VERSION\}" == \*-\* \]\]; then\s+DIST_TAG="next"/u,
    );
    assert.match(
      buildJob,
      /^\s+sha256:\s*\$\{\{\s*steps\.pack\.outputs\.sha256\s*\}\}/mu,
    );
    assert.match(
      buildJob,
      /^\s+dist_tag:\s*\$\{\{\s*steps\.pack\.outputs\.dist_tag\s*\}\}/mu,
    );

    assert.match(publishJob, /^\s+needs:\s*build-and-smoke\b/mu);
    assert.match(publishJob, /^\s+environment:\s*release\b/mu);
    assert.match(publishJob, /^\s+id-token:\s*write\b/mu);
    assert.match(publishJob, /actions\/download-artifact@[0-9a-f]{40}/u);
    assert.match(
      publishJob,
      /EXPECTED_SHA256:\s*\$\{\{\s*needs\.build-and-smoke\.outputs\.sha256\s*\}\}/u,
    );
    assert.match(
      publishJob,
      /DIST_TAG:\s*\$\{\{\s*needs\.build-and-smoke\.outputs\.dist_tag\s*\}\}/u,
    );
    assert.match(
      publishJob,
      /\[\[\s*!\s*"\$\{EXPECTED_SHA256\}"\s*=~\s*\^\[0-9a-f\]\{64\}\$\s*\]\]/u,
    );
    assert.match(
      publishJob,
      /\[\s*"\$\{DIST_TAG\}"\s*!=\s*"latest"\s*\]\s*&&\s*\[\s*"\$\{DIST_TAG\}"\s*!=\s*"next"\s*\]/u,
    );
    assert.match(publishJob, /sha256sum\s+-c\s+SHA256SUMS\.txt/u);
    assert.match(
      publishJob,
      /ACTUAL_SHA256="\$\(sha256sum "\$\{TARBALL_PATH\}" \| awk '\{print \$1\}'\)"/u,
    );
    assert.match(
      publishJob,
      /\[\s*"\$\{ACTUAL_SHA256\}"\s*!=\s*"\$\{EXPECTED_SHA256\}"\s*\]/u,
    );
    assert.match(
      publishJob,
      /npm publish\b.*--access public\b.*--provenance\b.*--tag "\$\{DIST_TAG\}"/u,
    );
    assert.doesNotMatch(
      publishJob,
      /smoke-npm-package\.ts|npm install|pnpm install/u,
    );

    const releaseExt = await readFile(
      '.github/workflows/release-extension.yml',
      'utf8',
    );
    const attestJob = extractWorkflowJob(releaseExt, 'build-and-attest');
    assert.match(attestJob, /^\s+environment:\s*release\b/mu);
    assert.match(attestJob, /\^\[0-9\]\+\(\\\.\[0-9\]\+\)\{1,3\}\$/u);
  });
});
