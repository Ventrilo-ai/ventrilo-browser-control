import type {
  DurableObjectJurisdiction as WorkersJurisdiction,
  ExecutionContext as WorkersExecutionContext,
  ExportedHandler as WorkersExportedHandler,
  WebSocket as WorkersWebSocket,
  WebSocketPair as WorkersWebSocketPair,
  WebSocketRequestResponsePair as WorkersWebSocketRequestResponsePair,
  DurableObjectStub,
  DurableObjectId,
  DurableObjectNamespaceGetDurableObjectOptions,
  RequestInit as WorkersRequestInit,
  Response as WorkersResponse,
  Rpc,
} from '@cloudflare/workers-types/index.ts';

// The SDK uses the standard Web AbortSignal. At runtime service bindings use
// that same native signal; only the two libraries' listener types differ.
interface SignalFetcher {
  fetch(
    input: string | URL,
    init: Omit<WorkersRequestInit, 'signal'> & { signal: AbortSignal },
  ): Promise<WorkersResponse>;
}

declare module '@cloudflare/workers-types/index.ts' {
  interface DurableObjectNamespace<
    T extends Rpc.DurableObjectBranded | undefined = undefined,
  > {
    get(
      id: DurableObjectId,
      options?: DurableObjectNamespaceGetDurableObjectOptions,
    ): DurableObjectStub<T> & SignalFetcher;
    getByName(
      name: string,
      options?: DurableObjectNamespaceGetDurableObjectOptions,
    ): DurableObjectStub<T> & SignalFetcher;
  }
}

// Agents and OAuth provider declarations reference these runtime types
// globally. Import only the platform contracts; its full globals conflict with
// the SDK's Node/Web types. `ExportedHandler` is narrowed to the Web
// `fetch` handler the OAuth provider calls.
declare global {
  type DurableObjectJurisdiction = WorkersJurisdiction;
  type ExecutionContext<Props = unknown> = WorkersExecutionContext<Props>;
  namespace Cloudflare {
    // Each Worker types its own environment where it handles requests.
    type Env = object;
  }
  type ExportedHandler<
    Env = unknown,
    QueueHandlerMessage = unknown,
    CfHostMetadata = unknown,
    Props = unknown,
  > = Omit<
    WorkersExportedHandler<Env, QueueHandlerMessage, CfHostMetadata, Props>,
    'fetch'
  > & {
    fetch?: (
      request: Request,
      env: Env,
      ctx: ExecutionContext<Props>,
    ) => Response | WorkersResponse | Promise<Response | WorkersResponse>;
  };
  var WebSocketPair: typeof WorkersWebSocketPair;
  var WebSocketRequestResponsePair: typeof WorkersWebSocketRequestResponsePair;

  interface ResponseInit {
    webSocket?: WorkersWebSocket;
  }
}
