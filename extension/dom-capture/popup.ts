import type { PopupRelayCommand } from './messages.ts';

interface PopupRelay {
  readonly id: string;
  readonly build: string;
  readonly untilMs: number;
  readonly finish: () => unknown;
}

// Serialized into MAIN. Keep all runtime dependencies inside this function.
export function runPopupRelay(
  command: PopupRelayCommand,
  build: string,
  namespace: string,
): unknown {
  // Each extension's own page slot; see contentRuntimeNamespace.
  const slot = `ventriloPopupRelay${namespace}`;
  function isController(value: unknown): value is PopupRelay {
    return (
      typeof value === 'object' &&
      value !== null &&
      'id' in value &&
      typeof value.id === 'string' &&
      'build' in value &&
      typeof value.build === 'string' &&
      'untilMs' in value &&
      typeof value.untilMs === 'number' &&
      Number.isFinite(value.untilMs) &&
      'finish' in value &&
      typeof value.finish === 'function'
    );
  }

  try {
    if (!/^[a-f0-9]{64}$/u.test(build) || !/^(?::[a-p]{32})?$/u.test(namespace))
      throw new Error('The popup helper build identity is invalid.');
    if (command.type === 'finish') {
      const relay: unknown = Reflect.get(window, slot);
      if (!isController(relay) || relay.build !== build)
        throw new Error(
          'The page has an incompatible popup relay build. Refresh its content helpers before using it.',
        );
      if (relay.id !== command.id)
        throw new Error('The popup relay belongs to another click.');
      const expired = Date.now() >= relay.untilMs;
      const urls = relay.finish();
      if (expired) throw new Error('The popup relay expired before finish.');
      return { ok: true, urls };
    }
    const current: unknown = Reflect.get(window, slot);
    if (current !== undefined) {
      if (!isController(current) || current.build !== build)
        throw new Error(
          'The page has an incompatible popup relay build. Refresh its content helpers before using it.',
        );
      throw new Error('A popup relay is already active.');
    }
    const remaining = command.untilMs - Date.now();
    if (
      !Number.isFinite(command.untilMs) ||
      remaining <= 0 ||
      remaining > 15_000
    )
      throw new Error('The popup relay has no valid remaining budget.');
    const descriptor = Object.getOwnPropertyDescriptor(window, 'open');
    if (
      descriptor?.configurable !== true ||
      !Object.hasOwn(descriptor, 'value')
    )
      throw new Error('The page window.open cannot be scoped for a click.');
    const original = window.open.bind(window);
    const urls: string[] = [];
    const errors: unknown[] = [];
    let outcome:
      | { readonly ok: true; readonly urls: readonly string[] }
      | { readonly ok: false; readonly cause: unknown }
      | undefined;
    let active = false;
    let installed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const enter = (): void => {
      active = true;
    };
    const leave = (): void => {
      cleanup();
    };
    const proxy: typeof window.open = (url, target, features) => {
      if (!active || navigator.userActivation.isActive)
        return original(url, target, features);
      const requestedTarget: unknown = target;
      if (
        requestedTarget !== undefined &&
        typeof requestedTarget !== 'string'
      ) {
        errors.push(
          new TypeError(
            'Popup relay requires a string browsing-context target.',
          ),
        );
        return null;
      }
      const name =
        requestedTarget === undefined || requestedTarget === ''
          ? '_blank'
          : requestedTarget.toLowerCase();
      if (['_self', '_parent', '_top'].includes(name))
        return original(url, target, features);
      try {
        if (name !== '_blank')
          throw new Error('Popup relay supports new unnamed tabs only.');
        if (url === undefined || String(url) === '')
          throw new Error(
            'Popup relay requires an explicit HTTP or HTTPS URL.',
          );
        const baseURI = Reflect.get(Node.prototype, 'baseURI', document);
        const requested = new URL(String(url), baseURI);
        if (!['http:', 'https:'].includes(requested.protocol))
          throw new Error('Popup relay supports HTTP and HTTPS URLs only.');
        urls.push(requested.href);
      } catch (cause) {
        errors.push(cause);
      }
      // A background extension tab cannot supply a synchronous WindowProxy.
      return null;
    };
    const cleanup = (): void => {
      if (outcome !== undefined) return;
      active = false;
      EventTarget.prototype.removeEventListener.call(
        document,
        command.events.enter,
        enter,
        true,
      );
      EventTarget.prototype.removeEventListener.call(
        document,
        command.events.leave,
        leave,
        true,
      );
      try {
        if (installed) {
          installed = false;
          const current = Object.getOwnPropertyDescriptor(window, 'open');
          if (
            current?.value !== proxy ||
            current.configurable !== descriptor.configurable ||
            current.enumerable !== descriptor.enumerable ||
            current.writable !== descriptor.writable
          )
            throw new Error(
              'The page replaced window.open during the click; its replacement was preserved.',
            );
          Object.defineProperty(window, 'open', descriptor);
        }
        if (errors.length > 0)
          throw new AggregateError(
            errors,
            `A requested popup could not be relayed: ${errors.map((cause) => (cause instanceof Error ? cause.message : String(cause))).join('; ')}`,
            { cause: errors[0] },
          );
        outcome = { ok: true, urls: [...urls] };
      } catch (cause) {
        outcome = { ok: false, cause };
      }
    };
    const dispose = (): void => {
      cleanup();
      clearTimeout(timer);
      window.removeEventListener('pagehide', onPageHide, true);
      if (Reflect.get(window, slot) === relay)
        Reflect.deleteProperty(window, slot);
    };
    const relay: PopupRelay = {
      id: command.id,
      build,
      untilMs: command.untilMs,
      finish: () => {
        dispose();
        if (outcome === undefined)
          throw new Error('The popup relay did not retain its cleanup result.');
        if (!outcome.ok) throw outcome.cause;
        return outcome.urls;
      },
    };
    const onPageHide = (event: PageTransitionEvent): void => {
      if (!event.isTrusted) return;
      dispose();
      if (outcome?.ok === false)
        console.error(
          new Error('Popup relay cleanup failed during pagehide.', {
            cause: outcome.cause,
          }),
        );
    };
    try {
      Object.defineProperty(window, slot, {
        value: relay,
        configurable: true,
      });
      Object.defineProperty(window, 'open', { ...descriptor, value: proxy });
      installed = true;
      EventTarget.prototype.addEventListener.call(
        document,
        command.events.enter,
        enter,
        true,
      );
      EventTarget.prototype.addEventListener.call(
        document,
        command.events.leave,
        leave,
        true,
      );
      window.addEventListener('pagehide', onPageHide, true);
      timer = setTimeout(() => {
        dispose();
        if (outcome?.ok === false)
          console.error(
            new Error('Popup relay cleanup failed on expiry.', {
              cause: outcome.cause,
            }),
          );
      }, remaining);
    } catch (cause) {
      dispose();
      if (outcome?.ok === false)
        throw new AggregateError(
          [cause, outcome.cause],
          'Popup relay installation and cleanup failed.',
          { cause },
        );
      throw cause;
    }
    return { ok: true, urls: [] };
  } catch (cause) {
    return {
      ok: false,
      error: cause instanceof Error ? cause.message : String(cause),
    };
  }
}
