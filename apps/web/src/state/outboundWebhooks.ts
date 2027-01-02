import { createOutboundWebhookEnvironmentAtoms } from "@t3tools/client-runtime/state/outboundWebhooks";

import { connectionAtomRuntime } from "../connection/runtime";

export const outboundWebhookEnvironment =
  createOutboundWebhookEnvironmentAtoms(connectionAtomRuntime);
