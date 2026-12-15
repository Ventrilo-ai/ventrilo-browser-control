import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  attachedFileSchema,
  chatAttachmentInputSchema,
  checksumChatAttachment,
  checksumFileBytes,
  fileBytesInputSchema,
  fileMimeTypeSchema,
  fileNameSchema,
  fileUploadDeclarationSchema,
  FileTransferError,
  parseChatAttachmentAllowedHosts,
  readDeclaredFileBytes,
} from '../../src/files/index.ts';

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join(
    '',
  );
}

void it('accepts valid basenames (including Unicode, spaces, and dotfiles) and rejects path separators, control chars, bidi overrides, and lone surrogates', () => {
  for (const valid of [
    'report.pdf',
    'Q3 board pack (final).pdf',
    '.env',
    '.gitignore',
    '日本語-レポート.txt',
    'a'.repeat(255),
  ])
    assert.equal(fileNameSchema.safeParse(valid).success, true, valid);

  for (const invalid of [
    '',
    '.',
    '..',
    'dir/report.pdf',
    'dir\\report.pdf',
    '/etc/passwd',
    'report\0.pdf',
    'report\n.pdf',
    'report\r.pdf',
    'report\t.pdf',
    'report\u202Efdp.exe',
    'report\u2066name.pdf',
    'lone-\uD800-surrogate.pdf',
    'a'.repeat(256),
  ]) {
    assert.equal(fileNameSchema.safeParse(invalid).success, false, invalid);
    assert.equal(
      fileBytesInputSchema.safeParse({
        file_name: invalid,
        content_base64: '',
      }).success,
      false,
    );
    assert.equal(
      fileUploadDeclarationSchema.safeParse({
        file_name: invalid,
        size_bytes: 0,
        sha256: 'a'.repeat(64),
      }).success,
      false,
    );
    assert.equal(
      chatAttachmentInputSchema.safeParse({
        download_url: 'https://files.example.com/a',
        file_id: 'f1',
        file_name: invalid,
      }).success,
      false,
    );
    assert.equal(
      attachedFileSchema.safeParse({
        file_name: invalid,
        size_bytes: 0,
        sha256: 'a'.repeat(64),
      }).success,
      false,
    );
  }
});

void it('validates mime_type with bounded linear RFC 9110 checks allowing empty string and ASCII parameters', () => {
  for (const valid of [
    '',
    'application/pdf',
    'image/svg+xml',
    'text/plain; charset=utf-8',
    'text/plain; charset="utf-8"; boundary="a\\"b"',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  ])
    assert.equal(fileMimeTypeSchema.safeParse(valid).success, true, valid);

  for (const invalid of [
    'not-a-mime',
    'text/',
    '/plain',
    'text/plain ',
    'text/plain;',
    'text/plain; charset=',
    'text/plain; charset="unterminated',
    'text/plain; charset="dangling\\',
    'text/plain\r\nX-Test: 1',
    'text/plain\t; charset=utf-8',
    'text/plain; charset=utf-8é',
    `application/${'a'.repeat(117)}`,
  ]) {
    assert.equal(fileMimeTypeSchema.safeParse(invalid).success, false, invalid);
    assert.equal(
      fileBytesInputSchema.safeParse({
        file_name: 'ok.txt',
        mime_type: invalid,
        content_base64: '',
      }).success,
      false,
    );
    assert.equal(
      chatAttachmentInputSchema.safeParse({
        download_url: 'https://files.example.com/a',
        file_id: 'f1',
        mime_type: invalid,
      }).success,
      false,
    );
  }
});

void it('rejects invalid filenames and MIME types in checksumFileBytes with invalid-file-bytes', async () => {
  await assert.rejects(
    checksumFileBytes({
      file_name: '../secret.txt',
      content_base64: 'AQID',
    }),
    (cause: unknown) =>
      cause instanceof FileTransferError && cause.code === 'invalid-file-bytes',
  );
  await assert.rejects(
    checksumFileBytes({
      file_name: 'ok.txt',
      mime_type: 'text/plain\r\nEvil: 1',
      content_base64: 'AQID',
    }),
    (cause: unknown) =>
      cause instanceof FileTransferError && cause.code === 'invalid-file-bytes',
  );
});

void it('cancels an already-aborted or oversized body stream in readDeclaredFileBytes without leaking the lock', async () => {
  const bytes = new Uint8Array([1, 2, 3]);
  const declared = {
    file_name: 'sample.bin',
    size_bytes: bytes.byteLength,
    sha256: await sha256Hex(bytes),
  };

  // Pre-aborted signal cancels without pulling chunks and yields null.
  let pulledAborted = false;
  let cancelledAborted = false;
  const abortedStream = new ReadableStream<Uint8Array>({
    pull() {
      pulledAborted = true;
    },
    cancel() {
      cancelledAborted = true;
    },
  });
  const abortedController = new AbortController();
  abortedController.abort();
  assert.equal(
    await readDeclaredFileBytes(
      abortedStream,
      declared,
      abortedController.signal,
    ),
    null,
  );
  assert.equal(pulledAborted, false);
  assert.equal(cancelledAborted, true);
  assert.equal(abortedStream.locked, false);

  // Oversize body cancels the stream in finally and returns null.
  let cancelledOversize = false;
  let pulls = 0;
  const oversizeStream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        pulls += 1;
        controller.enqueue(new Uint8Array([1, 2, 3, 4]));
      },
      cancel() {
        cancelledOversize = true;
      },
    },
    { highWaterMark: 0 },
  );
  assert.equal(
    await readDeclaredFileBytes(
      oversizeStream,
      declared,
      new AbortController().signal,
    ),
    null,
  );
  assert.equal(pulls, 1);
  assert.equal(cancelledOversize, true);
  assert.equal(oversizeStream.locked, false);

  // Mid-stream abort cancels the stream, releases its lock, and returns null.
  let cancelledMidStream = false;
  const midStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2]));
    },
    cancel() {
      cancelledMidStream = true;
    },
  });
  const midController = new AbortController();
  const pendingMid = readDeclaredFileBytes(
    midStream,
    declared,
    midController.signal,
  );
  await new Promise((resolve) => setImmediate(resolve));
  midController.abort();
  assert.equal(await pendingMid, null);
  assert.equal(cancelledMidStream, true);
  assert.equal(midStream.locked, false);
});

void it('enforces the 15-second deadline during checksumChatAttachment body streaming and cancels oversized bodies', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });

  // Slow body stream aborts on the 15s deadline and throws file-download-deadline
  // instead of returning a truncated partial receipt.
  let stalledCancelled = false;
  const stalledStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2]));
    },
    cancel() {
      stalledCancelled = true;
    },
  });
  const fetchMock = context.mock.method(globalThis, 'fetch', () =>
    Promise.resolve(
      new Response(stalledStream, {
        status: 200,
        headers: { 'Content-Type': 'application/octet-stream' },
      }),
    ),
  );
  const pending = checksumChatAttachment({
    download_url: 'https://files.oaiusercontent.com/slow',
    file_id: 'slow-1',
    file_name: 'slow.bin',
    mime_type: 'application/octet-stream',
  });
  // Let fetch resolve and readFileBytes enter reader.read() on the second chunk.
  await new Promise((resolve) => setImmediate(resolve));
  context.mock.timers.tick(15_000);
  await assert.rejects(
    pending,
    (cause: unknown) =>
      cause instanceof FileTransferError &&
      cause.code === 'file-download-deadline',
  );
  assert.equal(stalledCancelled, true);
  assert.equal(stalledStream.locked, false);

  // Oversize streamed response without Content-Length cancels reader and throws file-size-limit.
  let oversizeCancelled = false;
  let chunks = 0;
  const oversizeStream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        chunks += 1;
        controller.enqueue(new Uint8Array(6 * 1024 * 1024));
      },
      cancel() {
        oversizeCancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  fetchMock.mock.mockImplementationOnce(() =>
    Promise.resolve(new Response(oversizeStream, { status: 200 })),
  );
  await assert.rejects(
    checksumChatAttachment({
      download_url: 'https://files.oaiusercontent.com/large',
      file_id: 'large-1',
    }),
    (cause: unknown) =>
      cause instanceof FileTransferError && cause.code === 'file-size-limit',
  );
  assert.equal(chunks, 2);
  assert.equal(oversizeCancelled, true);
  assert.equal(oversizeStream.locked, false);
});

void it('enforces the fail-closed attachment CDN host allowlist, standard HTTPS port, and no-redirect checks', async (context) => {
  assert.deepEqual(parseChatAttachmentAllowedHosts(undefined), [
    'files.openai.com',
    '.oaiusercontent.com',
  ]);
  assert.deepEqual(
    parseChatAttachmentAllowedHosts('Files.Example.Test, .cdn.example.test '),
    ['files.example.test', '.cdn.example.test'],
  );
  // Any empty, wildcard, IP, localhost, reserved domain, hex-IPv4, single-label, or malformed override fails closed.
  for (const invalid of [
    '',
    '   ',
    null,
    42,
    '*',
    '*.oaiusercontent.com',
    '.com',
    'localhost',
    'foo.localhost',
    'svc.internal',
    'home.arpa',
    '.home.arpa',
    'router.home.arpa',
    '127.0.0.1',
    '127.0.0.0x1,files.openai.com',
    'host.a',
    '[::1]',
    'https://files.oaiusercontent.com',
    'files.oaiusercontent.com:443',
    'files.oaiusercontent.com.',
    'files.oaiusercontent.com,,',
    Array.from({ length: 33 }, (_, i) => `h${String(i)}.example.test`).join(
      ',',
    ),
  ])
    assert.deepEqual(
      parseChatAttachmentAllowedHosts(invalid),
      [],
      String(invalid),
    );

  let fetchCalls = 0;
  const fetchMock = context.mock.method(globalThis, 'fetch', () => {
    fetchCalls += 1;
    return Promise.resolve(
      new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { 'Content-Type': 'application/octet-stream' },
      }),
    );
  });

  // Disallowed hosts and custom ports fail closed before any outbound fetch.
  for (const url of [
    'https://files.example.com/a',
    'https://oaiusercontent.com/a',
    'https://evil-oaiusercontent.com/a',
    'https://files.oaiusercontent.com.evil.example/a',
    'https://files.oaiusercontent.com./a',
    'https://api.openai.com/a',
    'https://home.arpa/a',
    'https://router.home.arpa/a',
    'https://169.254.169.254/latest/meta-data/',
    'https://127.0.0.1/a',
  ]) {
    await assert.rejects(
      checksumChatAttachment({ download_url: url, file_id: 'blocked' }),
      (cause: unknown) =>
        cause instanceof FileTransferError &&
        cause.code === 'attachment-host-not-allowed',
      url,
    );
  }
  await assert.rejects(
    checksumChatAttachment(
      { download_url: 'https://home.arpa/a', file_id: 'blocked-home' },
      { allowedHosts: ['home.arpa'] },
    ),
    (cause: unknown) =>
      cause instanceof FileTransferError &&
      cause.code === 'attachment-host-not-allowed',
  );
  await assert.rejects(
    checksumChatAttachment(
      { download_url: 'https://files.openai.com/a', file_id: 'mixed-invalid' },
      { allowedHosts: ['files.openai.com', 'home.arpa'] },
    ),
    (cause: unknown) =>
      cause instanceof FileTransferError &&
      cause.code === 'attachment-host-not-allowed',
  );
  await assert.rejects(
    checksumChatAttachment({
      download_url: 'https://files.oaiusercontent.com:8443/a',
      file_id: 'port',
    }),
    (cause: unknown) =>
      cause instanceof FileTransferError &&
      cause.code === 'invalid-file-reference',
  );
  assert.equal(fetchCalls, 0);

  // Default OpenAI CDN hosts succeed (case-insensitive hostname).
  for (const url of [
    'https://files.openai.com/sample.bin',
    'https://files.oaiusercontent.com/sample.bin',
    'https://FILES09.OAIUSERCONTENT.COM/sample.bin',
  ]) {
    const ok = await checksumChatAttachment({
      download_url: url,
      file_id: 'ok-1',
      file_name: 'sample.bin',
    });
    assert.equal(ok.size_bytes, 3);
  }
  assert.equal(fetchCalls, 3);

  // Explicit override permits only the configured host and denies OpenAI defaults.
  const customHosts = parseChatAttachmentAllowedHosts(
    'staging-cdn.example.test',
  );
  await assert.rejects(
    checksumChatAttachment(
      {
        download_url: 'https://files.oaiusercontent.com/sample.bin',
        file_id: 'default-denied',
      },
      { allowedHosts: customHosts },
    ),
    (cause: unknown) =>
      cause instanceof FileTransferError &&
      cause.code === 'attachment-host-not-allowed',
  );
  const customOk = await checksumChatAttachment(
    {
      download_url: 'https://staging-cdn.example.test/sample.bin',
      file_id: 'custom-ok',
    },
    { allowedHosts: customHosts },
  );
  assert.equal(customOk.size_bytes, 3);
  assert.equal(fetchCalls, 4);

  // A redirect response (302) is explicitly rejected.
  fetchMock.mock.mockImplementationOnce(() =>
    Promise.resolve(
      new Response(null, {
        status: 302,
        headers: { Location: 'https://evil.example/secret' },
      }),
    ),
  );
  await assert.rejects(
    checksumChatAttachment({
      download_url: 'https://files.oaiusercontent.com/redirect',
      file_id: 'redir',
    }),
    (cause: unknown) =>
      cause instanceof FileTransferError &&
      cause.code === 'file-download-rejected',
  );
});
