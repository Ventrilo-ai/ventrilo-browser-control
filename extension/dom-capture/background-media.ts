// Media in tabs a task opened. Chrome holds a video's load in a tab that was
// never shown, so its capture has no frame to draw. It stops holding once the
// frame has played any media, so each document such a tab loads plays a
// silent, script-made stream as it starts: a frame from another site needs its
// own, and the video reader learns from it that its document's loads proceed.
// The tab is muted first and until it is shown, because media that loads can
// also play. Chrome keeps muted autoplay from running in a hidden tab; playback
// with sound, where the page is allowed it, would run on unseen and unheard, so
// each document pauses media as it starts and starts it again when shown.
//
// Chrome's record of the mute is the only state. A tab this extension muted
// that is not showing is one of these tabs, whichever worker asks; a person
// who changes the mute takes the tab out of this module's hands.

import { currentExclusionPolicy, excludedPage } from '../page-privacy.ts';

function report(message: string, cause: unknown): void {
  console.error(new Error(message, { cause }));
}

function mutedHere(tab: chrome.tabs.Tab): boolean {
  return (
    tab.mutedInfo?.muted === true &&
    tab.mutedInfo.extensionId === chrome.runtime.id
  );
}

// Whether a page at this address is one Capture would draw. An excluded page
// never is, so its media stays held. Nor is any page until the account's
// exclusions are known: this module acts outside a request, in a worker that
// may have just started or lost its connection.
function captured(url: string | undefined): boolean {
  return (
    url !== undefined &&
    currentExclusionPolicy() !== null &&
    /^https?:\/\//u.test(url) &&
    !excludedPage(url)
  );
}

/**
 * Serialized into a document's isolated world. Arranges that media the page
 * starts waits for the document to be shown, then plays a detached, muted
 * video of a one-frame canvas stream and releases it. Nothing enters the
 * page's DOM. A shown document's media is not held, so it is left alone.
 */
async function loadMediaPaused(): Promise<'played' | 'shown' | 'failed'> {
  const isDocHidden = (doc: Document): boolean =>
    Reflect.get(Document.prototype, 'hidden', doc);
  const queryMedia = (): NodeListOf<HTMLMediaElement> =>
    Reflect.apply<Document, [string], NodeListOf<HTMLMediaElement>>(
      Reflect.get(Document.prototype, 'querySelectorAll'),
      document,
      ['video, audio'],
    );
  const createEl = <K extends keyof HTMLElementTagNameMap>(
    tag: K,
  ): HTMLElementTagNameMap[K] =>
    Reflect.apply<Document, [K], HTMLElementTagNameMap[K]>(
      Reflect.get(Document.prototype, 'createElement'),
      document,
      [tag],
    );
  if (!isDocHidden(document)) return 'shown';

  // Media the page starts waits for the document to be shown.
  const holdPlayback = (): void => {
    // How often each element was paused here. Three times, then a page that
    // starts its media again each time is left to play.
    const pauses = new WeakMap<HTMLMediaElement, number>();
    // The elements paused, wherever the page moves them. Held weakly, so one
    // the page drops is not kept alive until the tab is shown.
    const held: WeakRef<HTMLMediaElement>[] = [];
    const hold = (element: HTMLMediaElement): void => {
      const count = pauses.get(element) ?? 0;
      // A shown document's media is the page's own, even if a page listener
      // kept `shown` below from hearing of it.
      if (!isDocHidden(document) || element.paused || count === 3) return;
      if (count === 0) held.push(new WeakRef(element));
      pauses.set(element, count + 1);
      element.pause();
    };
    // By name, not by constructor: an element the page moved here from another
    // document keeps that document's constructor.
    const isMedia = (target: EventTarget | null): target is HTMLMediaElement =>
      target !== null &&
      'namespaceURI' in target &&
      'localName' in target &&
      target.namespaceURI === 'http://www.w3.org/1999/xhtml' &&
      (target.localName === 'video' || target.localName === 'audio');
    const started = (event: Event): void => {
      if (isMedia(event.target)) hold(event.target);
    };
    const shown = (): void => {
      if (isDocHidden(document)) return;
      window.removeEventListener('playing', started, true);
      window.removeEventListener('visibilitychange', shown, true);
      for (const reference of held) {
        const element = reference.deref();
        // Not one the page started again itself or took out of the document,
        // nor one it moved into a document that is still hidden.
        if (
          element === undefined ||
          !element.paused ||
          !element.isConnected ||
          isDocHidden(element.ownerDocument)
        )
          continue;
        element.play().catch((cause: unknown) => {
          console.warn(
            'Media paused while its tab was hidden did not start again.',
            cause,
          );
        });
      }
    };
    // Media events do not bubble; capture sees those of every element in the
    // document's own tree, and on the window it runs before the page's own
    // listeners in the document can stop the event.
    window.addEventListener('playing', started, true);
    window.addEventListener('visibilitychange', shown, true);
    // Media that was playing before this ran.
    for (const element of queryMedia())
      if (!element.ended && element.readyState > element.HAVE_CURRENT_DATA)
        hold(element);
  };
  // The tab's adoption and a navigation event can both reach one document.
  if (!Object.hasOwn(window, 'ventriloPlaybackHeld')) {
    window.ventriloPlaybackHeld = true;
    holdPlayback();
  }

  const canvas = createEl('canvas');
  canvas.width = 2;
  canvas.height = 2;
  const context = canvas.getContext('2d');
  if (context === null) return 'failed';
  context.fillRect(0, 0, 2, 2);
  const stream = canvas.captureStream(1);
  const player = createEl('video');
  player.muted = true;
  player.srcObject = stream;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const outcome = await Promise.race([
      player.play().then(
        (): 'played' => 'played',
        (): 'failed' => 'failed',
      ),
      new Promise<'failed'>((resolve) => {
        timer = setTimeout(() => {
          resolve('failed');
        }, 2_000);
      }),
    ]);
    // The snapshot's video reader then knows this document's loads proceed.
    if (outcome === 'played') window.ventriloMediaPlayed = true;
    return outcome;
  } finally {
    clearTimeout(timer);
    player.pause();
    player.srcObject = null;
    for (const track of stream.getTracks()) track.stop();
  }
}

// A document left unplayed keeps its media held, and its capture marks each
// such video “Video not loaded”.
function play(tab: number, documentId: string): void {
  chrome.scripting
    .executeScript({
      injectImmediately: true,
      target: { tabId: tab, documentIds: [documentId] },
      func: loadMediaPaused,
    })
    .then((results) => {
      if (results[0]?.result === 'failed')
        console.warn('A background document could not play a silent stream.');
    })
    .catch((cause: unknown) => {
      // A document that navigated away or closed first is ordinary.
      console.warn('A background document was not reached.', cause);
    });
}

// A shown tab loads media as any tab does. The mute is lifted only while it
// is still this extension's: a person who changed it since keeps their choice.
function release(tab: chrome.tabs.Tab): void {
  if (tab.id === undefined || !mutedHere(tab)) return;
  chrome.tabs.update(tab.id, { muted: false }).catch((cause: unknown) => {
    report('A shown task tab could not be unmuted.', cause);
  });
}

async function adopt(tab: number): Promise<void> {
  const muted = await chrome.tabs.update(tab, { muted: true });
  if (muted === undefined || !mutedHere(muted))
    throw new Error('Chrome did not mute the tab.');
  if (muted.active) {
    release(muted);
    return;
  }
  // Documents that committed before the tab was muted; later ones arrive as
  // navigation events. A tab whose top document is excluded is not captured,
  // whatever its frames hold.
  const frames =
    (await chrome.webNavigation.getAllFrames({ tabId: tab })) ?? [];
  if (!captured(frames.find((frame) => frame.frameId === 0)?.url)) return;
  for (const frame of frames)
    if (frame.documentLifecycle === 'active' && captured(frame.url))
      play(tab, frame.documentId);
}

/**
 * Lets a tab a task just opened in the background load its media before it is
 * shown, muted and not playing until then. Without the mute nothing is played,
 * so a failure leaves the tab as Chrome opened it.
 */
export function loadMediaWhileHidden(tab: number): void {
  void adopt(tab).catch((cause: unknown) => {
    report('A task tab’s media stays held until the tab is shown.', cause);
  });
}

/**
 * Registers the listeners that serve those tabs, at worker start so a
 * restarted worker unmutes a tab that is shown and, once the account's
 * exclusions are known again, plays in the documents that arrive.
 */
export function initializeBackgroundMedia(): void {
  chrome.webNavigation.onCommitted.addListener((event) => {
    if (
      event.tabId < 0 ||
      event.documentLifecycle !== 'active' ||
      !captured(event.url)
    )
      return;
    chrome.tabs
      .get(event.tabId)
      .then((tab) => {
        const top = event.frameId === 0 ? event.url : tab.url;
        if (mutedHere(tab) && !tab.active && captured(top))
          play(event.tabId, event.documentId);
      })
      .catch((cause: unknown) => {
        // A tab that closed first is ordinary.
        console.warn('A navigated tab was not reached.', cause);
      });
  });
  chrome.tabs.onActivated.addListener((event) => {
    chrome.tabs
      .get(event.tabId)
      .then(release)
      .catch((cause: unknown) => {
        // A tab that closed first is ordinary.
        console.warn('An activated tab was not reached.', cause);
      });
  });
  // Tabs shown while no worker ran to hear of it.
  chrome.tabs
    .query({ active: true, muted: true })
    .then((tabs) => {
      tabs.forEach(release);
    })
    .catch((cause: unknown) => {
      report('Shown task tabs could not be listed.', cause);
    });
}
