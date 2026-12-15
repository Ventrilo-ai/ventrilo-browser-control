// Loaded only into a standalone PDF's isolated world. Bundle the parser locally
// so PDF.js can use its in-process worker without loading remote code.
import 'pdfjs-dist/build/pdf.worker.mjs';
import { getDocument } from 'pdfjs-dist';

import { createDocumentElement, ofDocument } from './element-members.ts';
import type { PdfResult } from './messages.ts';

async function readPdf(
  mode: 'text' | 'image',
  query: string | null,
  untilMs: number,
): Promise<PdfResult> {
  if (ofDocument(document, 'contentType') !== 'application/pdf')
    throw new Error('The PDF document changed.');
  const url = location.href;
  function remaining(): number {
    const ms = Math.floor(untilMs - Date.now());
    if (!Number.isFinite(ms) || ms <= 0) throw new Error('PDF read expired.');
    return ms;
  }
  const response = await fetch(url, {
    credentials: 'omit',
    redirect: 'error',
    mode: 'same-origin',
    referrerPolicy: 'no-referrer',
    signal: AbortSignal.timeout(Math.min(6000, remaining())),
  });
  if (
    !response.ok ||
    response.body === null ||
    response.headers
      .get('Content-Type')
      ?.split(';')[0]
      ?.trim()
      .toLowerCase() !== 'application/pdf'
  )
    throw new Error('A public PDF response is required.');
  const reader = response.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > 10_485_760) {
      await reader.cancel();
      throw new Error('PDF exceeds the 10 MiB reading limit.');
    }
    chunks.push(value);
  }
  const data = await new Blob(chunks).arrayBuffer();
  const timeout = remaining();
  const task = getDocument({
    data,
    isEvalSupported: false,
    useWasm: false,
    maxImageSize: 8_000_000,
    disableFontFace: true,
  });
  let render: { cancel(): void } | undefined;
  let cleanup: Promise<void> | undefined;
  const cancelled = Promise.withResolvers<never>();
  function stop(): void {
    cancelled.reject(new Error('PDF read cancelled.'));
    render?.cancel();
    cleanup ??= task.destroy();
  }
  const timer = window.setTimeout(stop, timeout);
  window.addEventListener('pagehide', stop, { once: true });
  task.onPassword = stop;
  async function read(): Promise<PdfResult> {
    const pdf = await task.promise;
    let text = '';
    let pageNumber = 1;
    let found = false;
    let complete = true;
    const pagesToRead = mode === 'text' || query !== null ? pdf.numPages : 0;
    for (let index = 1; index <= pagesToRead; index++) {
      remaining();
      if (index > 100 || (mode === 'text' && text.length >= 120_000)) {
        complete = false;
        break;
      }
      const page = await pdf.getPage(index);
      const content = await page.getTextContent();
      const line = content.items
        .map((item) =>
          'str' in item ? item.str + (item.hasEOL ? ' ' : '') : '',
        )
        .join('')
        .replace(/\s+/gu, ' ')
        .trim();
      if (!line) complete = false;
      if (mode === 'text')
        text += 'Page ' + String(index) + '\n' + line + '\n\n';
      if (query !== null && line.toLowerCase().includes(query.toLowerCase())) {
        found = true;
        pageNumber = index;
        break;
      }
    }
    if (mode === 'text')
      return {
        url,
        text: text.slice(0, 120_000),
        complete: complete && text.length <= 120_000,
      };
    const page = await pdf.getPage(pageNumber);
    const base = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({
      scale: Math.min(2, 1400 / base.width, 1800 / base.height),
    });
    const canvas = createDocumentElement(document, 'canvas');
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    remaining();
    const rendering = page.render({ canvas, viewport });
    render = rendering;
    await rendering.promise;
    render = undefined;
    remaining();
    return {
      url,
      png: canvas.toDataURL('image/png').slice('data:image/png;base64,'.length),
      found,
      complete,
      pageNumber,
      total: pdf.numPages,
    };
  }
  try {
    return await Promise.race([read(), cancelled.promise]);
  } finally {
    window.clearTimeout(timer);
    window.removeEventListener('pagehide', stop);
    stop();
    await cleanup;
  }
}
window.ventriloReadPdf = readPdf;
