// The OAuth provider's declarations import `WorkerEntrypoint` from the Workers
// runtime module. The named account-deletion entrypoint also uses this minimal
// runtime class shape; the public endpoint retains its ordinary fetch handler.
declare module 'cloudflare:workers' {
  import type { CloudflareWorkersModule } from '@cloudflare/workers-types/index.ts';

  export const DurableObject: typeof CloudflareWorkersModule.DurableObject;

  export abstract class WorkerEntrypoint<Env = Cloudflare.Env, Props = object> {
    protected ctx: ExecutionContext<Props>;
    protected env: Env;
    constructor(ctx: ExecutionContext, env: Env);
    fetch?(request: Request): Response | Promise<Response>;
  }
}
