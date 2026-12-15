// Injected into each document's ISOLATED world at document_start, before any
// page script, so the record of what the document requested and what its
// policy refused starts complete.

import {
  installFrameIdentityInterceptor,
  recordDocumentLoads,
} from './document-loads.ts';

recordDocumentLoads(window);
installFrameIdentityInterceptor(window);
