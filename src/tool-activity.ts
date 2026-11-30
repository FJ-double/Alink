import type { McpRegistrationTarget } from "./mcp-modern-server.js";

export type TrackToolActivity = <T>(operation: () => Promise<T>) => Promise<T>;

export class ToolActivityTracker {
  private readonly active = new Set<Promise<unknown>>();
  private paused = false;

  pauseIfIdle(): boolean {
    if (this.active.size > 0) return false;
    this.paused = true;
    return true;
  }
  resume(): void { this.paused = false; }

  readonly track: TrackToolActivity = <T>(operation: () => Promise<T>): Promise<T> => {
    if (this.paused) return Promise.reject(new Error("Service maintenance; retry after the service resumes."));
    const promise = operation();
    this.active.add(promise);
    const remove = () => this.active.delete(promise);
    void promise.then(remove, remove);
    return promise;
  };

  async waitForIdle(): Promise<void> {
    while (this.active.size > 0) {
      await Promise.allSettled(Array.from(this.active));
    }
  }
}

export function withTrackedToolHandlers(
  server: McpRegistrationTarget,
  trackToolActivity: TrackToolActivity,
): McpRegistrationTarget {
  return {
    registerTool: ((...args: unknown[]) => {
      const handler = args.at(-1) as (...handlerArgs: unknown[]) => unknown;
      return (server.registerTool as (...callArgs: unknown[]) => unknown)(
        ...args.slice(0, -1),
        (...handlerArgs: unknown[]) => trackToolActivity(
          () => Promise.resolve(handler(...handlerArgs)),
        ),
      );
    }) as McpRegistrationTarget["registerTool"],
    registerResource: server.registerResource.bind(server),
  };
}
