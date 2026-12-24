/**
 * PRIVATE Cordis adapter (`packages/plugin-host/src/composition/cordis-adapter.ts`).
 *
 * Isolates `@deepseek-ai/cordis` behind host-owned lifecycle primitives so no
 * Cordis internal types (`Context`, `Fork`, `EffectScope`, etc.) ever leak into
 * `@aicr/plugin-sdk` or public host APIs.
 */
import { Context } from "@deepseek-ai/cordis";

import type { Dispose } from "@aicr/plugin-sdk";

export interface GenerationScopeHandle {
  readonly generationId: string;
  createPluginScope(instanceId: string): PluginScopeHandle;
  dispose(): Promise<void>;
}

export interface PluginScopeHandle {
  readonly instanceId: string;
  registerDisposer(disposer: Dispose): void;
  dispose(): Promise<void>;
}

export function createCordisGenerationScope(generationId: string): GenerationScopeHandle {
  const rootContext = new Context();
  const pluginScopes: PluginScopeHandle[] = [];
  let disposed = false;

  return {
    generationId,
    createPluginScope(instanceId: string): PluginScopeHandle {
      const disposers: Dispose[] = [];
      let scopeDisposed = false;

      // Isolate each plugin instance inside its own Cordis fiber scope.
      const fork = rootContext.plugin({
        name: `aicr:${generationId}:${instanceId}`,
        apply(ctx) {
          ctx.effect(() => async () => {
            if (scopeDisposed) return;
            scopeDisposed = true;
            for (let i = disposers.length - 1; i >= 0; i -= 1) {
              try {
                await disposers[i]!();
              } catch {
                // Error containment during teardown
              }
            }
            disposers.length = 0;
          });
        },
      });

      const handle: PluginScopeHandle = {
        instanceId,
        registerDisposer(disposer: Dispose): void {
          disposers.push(disposer);
        },
        async dispose(): Promise<void> {
          if (scopeDisposed) return;
          scopeDisposed = true;
          // Dispose plugin effects/contributions in strict reverse (LIFO) order;
          // a single throwing disposer must never prevent subsequent cleanups.
          for (let i = disposers.length - 1; i >= 0; i -= 1) {
            try {
              await disposers[i]!();
            } catch {
              // Error containment during teardown
            }
          }
          disposers.length = 0;
          try {
            await fork.dispose();
          } catch {
            // Ignore Cordis double-dispose
          }
        },
      };

      pluginScopes.push(handle);
      return handle;
    },
    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      for (let i = pluginScopes.length - 1; i >= 0; i -= 1) {
        await pluginScopes[i]!.dispose();
      }
      pluginScopes.length = 0;
      try {
        await rootContext.fiber.dispose();
      } catch {
        // Ignore teardown errors on already stopped context
      }
    },
  };
}
