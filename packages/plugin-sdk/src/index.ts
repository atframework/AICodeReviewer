import type { Hooks, Ports } from "./contracts/index.js";
import type { BindingId, ContributionId, Scope } from "./schemas/index.js";

export const SDK_VERSION = "1.0.0" as const;

export type Dispose = () => void | Promise<void>;

export interface PluginContext<C = Record<string, unknown>> {
  readonly config: Readonly<C>;
  readonly scope: Scope;
  use<K extends keyof Ports>(port: K, binding: BindingId): Ports[K];
  provide<K extends keyof Ports>(port: K, id: ContributionId, impl: Ports[K]): Dispose;
  on<K extends keyof Hooks>(hook: K, handler: Hooks[K]): Dispose;
  effect(open: () => Promise<Dispose> | Dispose): Promise<void>;
}

export interface Plugin<C = Record<string, unknown>> {
  activate(ctx: PluginContext<C>): Promise<void>;
}

export function definePlugin<C = Record<string, unknown>>(plugin: Plugin<C>): Plugin<C> {
  return plugin;
}

export * from "./errors/index.js";
export * from "./events/index.js";
export * from "./schemas/index.js";
export type { Hooks, Ports, AfterHandler, AfterHookEvent, BeforeHandler, BeforeHookInput, BeforeResult, HookHandler } from "./contracts/index.js";
