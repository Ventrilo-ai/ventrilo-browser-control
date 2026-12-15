import {
  connectorConfirmedSchema,
  connectorExclusionsSchema,
  parseBrowserRequest,
  unsupportedBrowserCommandResponse,
  type BrowserRequest,
  type BrowserResponse,
} from '../src/browser-bridge/index.ts';
import {
  connectorReadySchema,
  type ConnectorReady,
} from '../src/monitor/index.ts';

type ConnectorConfirmation = ReturnType<typeof connectorConfirmedSchema.parse>;
type ConnectorExclusions = ReturnType<typeof connectorExclusionsSchema.parse>;

export interface SocketMessageRouterOptions {
  readonly browserIdentity: string;
  readonly isReady: () => boolean;
  readonly hasAccountSession: () => boolean;
  readonly onConfirmed: (confirmation: ConnectorConfirmation) => void;
  readonly onExclusions: (update: ConnectorExclusions) => void;
  readonly onReady: (ready: ConnectorReady) => void;
  readonly onInvalid: (reason: string) => void;
  readonly onSendFailure: (
    requestId: string,
    operation: string,
    cause: unknown,
  ) => void;
  readonly onUnsupportedLog: (entry: {
    readonly requestId: string;
    readonly operation: string;
    readonly issues: readonly {
      readonly code: string;
      readonly path: readonly PropertyKey[];
      readonly keys?: readonly string[];
    }[];
  }) => void;
  readonly sendResponse: (response: BrowserResponse) => void;
  readonly dispatch: (command: BrowserRequest) => Promise<void>;
}

const maxLoggedOperationLength = 64;
const maxLoggedIssues = 16;

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/**
 * Route incoming cloud WebSocket text frames for one browser socket.
 *
 * Control messages are dispatched strictly by exact `type` discriminator before
 * command parsing. Valid command envelopes targeting this browser whose type or
 * parameters are unsupported answer `not-attempted` and keep the socket open;
 * malformed frames, pre-handshake commands, duplicate in-flight IDs, and
 * misrouted browser IDs fail closed via `onInvalid`.
 */
export function createSocketMessageRouter(
  options: SocketMessageRouterOptions,
): {
  readonly handleFrame: (data: unknown) => void;
  readonly reset: () => void;
} {
  const activeRequests = new Set<string>();
  let closed = false;

  function handleFrame(data: unknown): void {
    if (closed) return;
    let message: unknown;
    try {
      if (typeof data !== 'string')
        throw new Error('Expected a JSON browser request.');
      try {
        message = JSON.parse(data);
      } catch (cause) {
        throw new Error('The cloud request is not valid JSON text.', { cause });
      }
      const controlType =
        typeof message === 'object' &&
        message !== null &&
        'type' in message &&
        typeof message.type === 'string'
          ? message.type
          : undefined;
      if (controlType === 'connector_accepted') {
        options.onConfirmed(connectorConfirmedSchema.parse(message));
        return;
      }
      if (controlType === 'page_exclusions') {
        if (!options.hasAccountSession())
          throw new Error(
            'Page exclusions are unavailable before account cleanup completes.',
          );
        options.onExclusions(connectorExclusionsSchema.parse(message));
        return;
      }
      if (controlType === 'connector_ready') {
        options.onReady(connectorReadySchema.parse(message));
        return;
      }
      if (!options.isReady())
        throw new Error(
          'Browser commands are unavailable before account cleanup completes.',
        );
    } catch (cause) {
      options.onInvalid(errorMessage(cause));
      return;
    }

    const parsed = parseBrowserRequest(message, options.browserIdentity);
    if (parsed.status === 'invalid') {
      options.onInvalid(parsed.reason);
      return;
    }
    const requestId = parsed.status === 'ok' ? parsed.request.id : parsed.id;
    if (activeRequests.has(requestId)) {
      options.onInvalid('Duplicate in-flight cloud request ID.');
      return;
    }
    if (parsed.status === 'unsupported') {
      const operation = parsed.type.slice(0, maxLoggedOperationLength);
      options.onUnsupportedLog({
        requestId: parsed.id,
        operation,
        issues: parsed.issues.slice(0, maxLoggedIssues),
      });
      try {
        options.sendResponse(unsupportedBrowserCommandResponse(parsed.id));
      } catch (cause) {
        options.onSendFailure(parsed.id, operation, cause);
      }
      return;
    }

    const command = parsed.request;
    activeRequests.add(command.id);
    void options
      .dispatch(command)
      .catch((cause: unknown) => {
        if (!closed) options.onSendFailure(command.id, command.type, cause);
      })
      .finally(() => {
        activeRequests.delete(command.id);
      });
  }

  function reset(): void {
    closed = true;
    activeRequests.clear();
  }

  return { handleFrame, reset };
}
