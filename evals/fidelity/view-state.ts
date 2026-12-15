interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface ViewState {
  readonly scrollY: number;
  readonly scrollHeight: number;
  /** Scrollbar gutters, videos and ad frames, blacked out before comparing. */
  readonly masks: readonly Rect[];
}

/**
 * Runs in the page: the top document's scroll position and the regions every
 * comparison masks. Self-contained, so it can be passed to Playwright's
 * evaluate or to chrome.scripting.executeScript.
 */
export function viewState(): ViewState {
  // The baseline benchmark's ad markers and the hosts EasyList blocks most.
  const adHosts = [
    '33across.com',
    '3lift.com',
    'adform.net',
    'adnxs.com',
    'adsrvr.org',
    'adservice.google.com',
    'amazon-adsystem.com',
    'bidswitch.net',
    'casalemedia.com',
    'criteo.com',
    'criteo.net',
    'dianomi.com',
    'doubleclick.net',
    'googleadservices.com',
    'googlesyndication.com',
    'gumgum.com',
    'indexww.com',
    'media.net',
    'mgid.com',
    'moatads.com',
    'nativo.com',
    'openx.net',
    'outbrain.com',
    'pubmatic.com',
    'revcontent.com',
    'rubiconproject.com',
    'sharethrough.com',
    'smartadserver.com',
    'sonobi.com',
    'taboola.com',
    'teads.tv',
    'triplelift.com',
    'yieldmo.com',
    'zergnet.com',
  ];
  function isAd(frame: HTMLIFrameElement): boolean {
    if (
      frame.id.startsWith('google_ads_iframe') ||
      frame.hasAttribute('data-google-container-id') ||
      frame.hasAttribute('data-is-safeframe') ||
      frame.title === '3rd party ad content'
    )
      return true;
    try {
      const host = new URL(frame.src, location.href).hostname;
      return adHosts.some((ad) => host === ad || host.endsWith(`.${ad}`));
    } catch {
      return false;
    }
  }
  const root = document.documentElement;
  const masks: { x: number; y: number; width: number; height: number }[] = [
    {
      x: root.clientWidth,
      y: 0,
      width: innerWidth - root.clientWidth,
      height: innerHeight,
    },
    {
      x: 0,
      y: root.clientHeight,
      width: innerWidth,
      height: innerHeight - root.clientHeight,
    },
  ];
  const media = [
    ...document.querySelectorAll('video'),
    ...[...document.querySelectorAll('iframe')].filter(isAd),
  ];
  for (const element of media) {
    const rect = element.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0)
      masks.push({
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
      });
  }
  return {
    scrollY: scrollY,
    scrollHeight: root.scrollHeight,
    masks: masks.filter((mask) => mask.width > 0 && mask.height > 0),
  };
}
