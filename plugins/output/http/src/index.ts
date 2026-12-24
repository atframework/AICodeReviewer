import { definePlugin, Port, type BindingId } from "@aicr/plugin-sdk";
import type { Delivery, Egress, Method } from "@aicr/plugin-sdk/contracts/output";

import { Output } from "./generated/contributions.js";

export interface HttpOutputConfig {
  readonly destination: BindingId;
  readonly credential: BindingId;
  readonly method: Method;
  readonly template: BindingId;
}

export function createHttpDelivery(
  config: HttpOutputConfig,
  egress: Egress,
): Delivery {
  const { destination, credential, method, template } = config;
  const status = egress.status?.bind(egress);

  return {
    async prepare(input, call) {
      return egress.prepare(
        {
          resultRef: input.resultRef,
          destination,
          credential,
          method,
          template,
        },
        call,
      );
    },
    async send(intent, call) {
      return egress.dispatch({ intentId: intent.id, digest: intent.digest }, call);
    },
    ...(status
      ? {
          reconcile: (intent, call) => status({ intentId: intent.id, digest: intent.digest }, call),
        }
      : {}),
  };
}

export default definePlugin<HttpOutputConfig>({
  async activate(ctx) {
    const egress = ctx.use(Port.Egress, ctx.config.destination);
    ctx.provide(Port.Output, Output.Http, createHttpDelivery(ctx.config, egress));
  },
});

export { Output };
