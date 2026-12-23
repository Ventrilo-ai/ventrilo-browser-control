import type { UploadActivationCommand } from './messages.ts';

interface UploadActivation {
  readonly id: string;
  readonly build: string;
  readonly finish: () => void;
}

// Serialized into MAIN. Only this synchronous activation scope replaces page APIs.
export function runUploadActivation(
  command: UploadActivationCommand,
  build: string,
  namespace: string,
): unknown {
  // Each extension's own page slot; see contentRuntimeNamespace.
  const slot = `ventriloUploadActivation${namespace}`;
  function isController(value: unknown): value is UploadActivation {
    return (
      typeof value === 'object' &&
      value !== null &&
      'id' in value &&
      typeof value.id === 'string' &&
      'build' in value &&
      typeof value.build === 'string' &&
      'finish' in value &&
      typeof value.finish === 'function'
    );
  }

  try {
    if (!/^[a-f0-9]{64}$/u.test(build) || !/^(?::[a-p]{32})?$/u.test(namespace))
      throw new Error('The upload helper build identity is invalid.');
    if (command.type === 'finish') {
      const activation: unknown = Reflect.get(window, slot);
      if (!isController(activation) || activation.build !== build)
        throw new Error(
          'The page has an incompatible upload helper build. Refresh its content helpers before using it.',
        );
      if (activation.id !== command.id)
        throw new Error('The upload activation lost its document or owner.');
      activation.finish();
      return { ok: true };
    }
    const current: unknown = Reflect.get(window, slot);
    if (current !== undefined) {
      if (!isController(current) || current.build !== build)
        throw new Error(
          'The page has an incompatible upload helper build. Refresh its content helpers before using it.',
        );
      throw new Error('An upload activation is already active.');
    }
    const events = command.events;
    const errors: unknown[] = [];
    let restoreHooks: (() => void) | undefined;

    function restore(
      owner: object,
      name: string,
      descriptor: PropertyDescriptor,
      replacement: unknown,
    ): void {
      const current = Object.getOwnPropertyDescriptor(owner, name);
      if (
        current === undefined ||
        current.value !== replacement ||
        current.configurable !== descriptor.configurable ||
        current.enumerable !== descriptor.enumerable ||
        current.writable !== descriptor.writable
      )
        throw new Error(
          `The page replaced ${name} during upload activation; its replacement was preserved.`,
        );
      Object.defineProperty(owner, name, descriptor);
    }

    function activate(event: Event): void {
      const target = event.composedPath()[0];
      // Through the prototypes: a form's named controls replace its members.
      if (
        !(target instanceof Element) ||
        Reflect.get(Node.prototype, 'ownerDocument', target) !== document
      )
        throw new Error('Upload activation requires its pictured source node.');
      const clickDescriptor = Object.getOwnPropertyDescriptor(
        HTMLElement.prototype,
        'click',
      );
      const pickerDescriptor = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'showPicker',
      );
      const click: unknown = clickDescriptor?.value;
      const showPicker: unknown = pickerDescriptor?.value;
      if (
        clickDescriptor?.configurable !== true ||
        typeof click !== 'function' ||
        pickerDescriptor?.configurable !== true ||
        typeof showPicker !== 'function'
      )
        throw new Error(
          'Native file-picker methods cannot be scoped for upload.',
        );
      const nativeClick = click;
      const nativeShowPicker = showPicker;

      function announce(input: HTMLInputElement): void {
        if (input.ownerDocument !== document) {
          errors.push(
            new Error('The activated file input left this document.'),
          );
          return;
        }
        const options = { bubbles: true, composed: true };
        if (input.isConnected) {
          input.dispatchEvent(new Event(events.input, options));
          return;
        }
        // A detached input cannot bubble to the document. Touch.target carries
        // the native node across worlds even where SubmitEvent.submitter is
        // retargeted to its shadow host. Only the private event type is sent.
        EventTarget.prototype.dispatchEvent.call(
          target,
          new TouchEvent(events.input, {
            ...options,
            changedTouches: [new Touch({ identifier: 0, target: input })],
          }),
        );
      }

      function suppressNativePicker(event: Event): void {
        const input = event.composedPath()[0];
        if (!(input instanceof HTMLInputElement) || input.type !== 'file')
          return;
        event.preventDefault();
        announce(input);
      }

      let active = true;
      function scopedClick(this: HTMLElement): void {
        if (
          active &&
          this instanceof HTMLInputElement &&
          this.type === 'file'
        ) {
          announce(this);
          return;
        }
        Reflect.apply(nativeClick, this, []);
      }
      function scopedPicker(this: HTMLInputElement): void {
        if (active && this.type === 'file') {
          announce(this);
          return;
        }
        Reflect.apply(nativeShowPicker, this, []);
      }

      let clickInstalled = false;
      let pickerInstalled = false;
      const cleanup = (): void => {
        active = false;
        EventTarget.prototype.removeEventListener.call(
          document,
          'click',
          suppressNativePicker,
          true,
        );
        if (pickerInstalled) {
          pickerInstalled = false;
          try {
            restore(
              HTMLInputElement.prototype,
              'showPicker',
              pickerDescriptor,
              scopedPicker,
            );
          } catch (cause) {
            errors.push(cause);
          }
        }
        if (clickInstalled) {
          clickInstalled = false;
          try {
            restore(
              HTMLElement.prototype,
              'click',
              clickDescriptor,
              scopedClick,
            );
          } catch (cause) {
            errors.push(cause);
          }
        }
      };
      restoreHooks = cleanup;
      try {
        Object.defineProperty(HTMLElement.prototype, 'click', {
          ...clickDescriptor,
          value: scopedClick,
        });
        clickInstalled = true;
        Object.defineProperty(HTMLInputElement.prototype, 'showPicker', {
          ...pickerDescriptor,
          value: scopedPicker,
        });
        pickerInstalled = true;
        EventTarget.prototype.addEventListener.call(
          document,
          'click',
          suppressNativePicker,
          true,
        );
        EventTarget.prototype.dispatchEvent.call(
          target,
          new Event(events.ready, { bubbles: true, composed: true }),
        );
      } finally {
        cleanup();
      }
    }

    const onActivate = (event: Event): void => {
      try {
        activate(event);
      } catch (cause) {
        errors.push(cause);
      }
    };
    const dispose = (): void => {
      clearTimeout(timer);
      EventTarget.prototype.removeEventListener.call(
        document,
        events.activate,
        onActivate,
        true,
      );
      window.removeEventListener('pagehide', onPageHide, true);
      restoreHooks?.();
      if (Reflect.get(window, slot) === activation)
        Reflect.deleteProperty(window, slot);
    };
    const onPageHide = (event: PageTransitionEvent): void => {
      if (!event.isTrusted) return;
      dispose();
      if (errors.length > 0)
        console.error(
          new AggregateError(errors, 'Upload cleanup failed during pagehide.', {
            cause: errors[0],
          }),
        );
    };
    const activation: UploadActivation = {
      id: command.id,
      build,
      finish: () => {
        dispose();
        if (errors.length > 0)
          throw new AggregateError(
            errors,
            `Upload activation or picker cleanup failed: ${errors.map((cause) => (cause instanceof Error ? cause.message : String(cause))).join('; ')}`,
            { cause: errors[0] },
          );
      },
    };
    const timer = setTimeout(() => {
      dispose();
      if (errors.length > 0)
        console.error(
          new AggregateError(errors, 'Upload cleanup failed on expiry.', {
            cause: errors[0],
          }),
        );
    }, 15000);
    Object.defineProperty(window, slot, {
      value: activation,
      configurable: true,
    });
    EventTarget.prototype.addEventListener.call(
      document,
      events.activate,
      onActivate,
      {
        capture: true,
        once: true,
      },
    );
    window.addEventListener('pagehide', onPageHide, true);
    return { ok: true };
  } catch (cause) {
    return {
      ok: false,
      error: cause instanceof Error ? cause.message : String(cause),
    };
  }
}
