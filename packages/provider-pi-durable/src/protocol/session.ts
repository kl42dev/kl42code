import type { PiDurableVersionOffer } from "@t3tools/contracts/piDurableHost";

import { V1_OFFER } from "./management.ts";

/** @public */
export {
  PiDurableBinding,
  PiDurableFeedCursor,
  PiDurableFeedFrame,
  PiDurableSessionCommand,
  PiDurableSessionRequest,
  type PiDurableSessionResult,
} from "@t3tools/contracts/piDurableHost";

export const NATIVE_SESSIONS_FEATURE = "native-sessions";
export const INSTANCE_MODELS_FEATURE = "instance-models";
const FULL_ACCESS_TOOLS_FEATURE = "full-access-tools";
export const PI_DURABLE_CODING_OFFER: PiDurableVersionOffer = {
  ...V1_OFFER,
  data: [
    {
      major: 1,
      minor: 3,
      features: [NATIVE_SESSIONS_FEATURE, INSTANCE_MODELS_FEATURE, FULL_ACCESS_TOOLS_FEATURE],
    },
  ],
  requiredFeatures: [NATIVE_SESSIONS_FEATURE, INSTANCE_MODELS_FEATURE, FULL_ACCESS_TOOLS_FEATURE],
};
