import { pageId } from './page-id.ts';
import { contentRuntimeBuild, contentRuntimeNamespace } from './build.ts';
import { fieldSelectors, isCssMaskedEditable } from './fields.ts';
import type { PageCommand, PageResult } from './messages.ts';
import { inspectDocument } from './page.ts';
import { pageEventNames } from './page-loads.ts';
import { extractDocumentText, resolveObservedLink } from './text.ts';
import { videoSupport } from './video.ts';

const events = pageEventNames(contentRuntimeNamespace);
let disposed = false;

async function runPageCommand(command: PageCommand): Promise<PageResult> {
  if (disposed)
    return {
      type: 'error',
      error: 'The page helper has retired.',
      rejection: 'content-refresh-required',
    };
  if (command.type === 'extract-text') {
    try {
      const result = await extractDocumentText(
        fieldSelectors.sensitive,
        events.settle,
        isCssMaskedEditable,
        pageId,
      );
      return result === 'editing-mode'
        ? { type: 'text-editing-mode' }
        : { type: 'text-extracted', page: result };
    } catch (cause) {
      return {
        type: 'error',
        error: cause instanceof Error ? cause.message : String(cause),
        rejection: 'text-extraction-failed',
      };
    }
  }
  if (command.type === 'resolve-observed-link') {
    try {
      return {
        type: 'observed-link',
        href: resolveObservedLink(command.ref),
      };
    } catch (cause) {
      return {
        type: 'error',
        error: cause instanceof Error ? cause.message : String(cause),
        rejection: 'link-resolution-failed',
      };
    }
  }
  return await inspectDocument(
    command,
    contentRuntimeBuild,
    fieldSelectors,
    events,
    videoSupport,
    isCssMaskedEditable,
    pageId,
  );
}

function disposePage(): void {
  disposed = true;
}

window.ventriloPageBuild = contentRuntimeBuild;
window.ventriloPage = Object.assign(runPageCommand, { dispose: disposePage });
