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

export const TURN_DELIVERY_FEATURE = "turn-delivery";
export const NATIVE_SESSION_OFFER: PiDurableVersionOffer = {
  ...V1_OFFER,
  data: [{ major: 1, minor: 2, features: [NATIVE_SESSIONS_FEATURE, TURN_DELIVERY_FEATURE] }],
};

export const INSTANCE_MODELS_FEATURE = "instance-models";
export const BOUND_STOP_ACK_FEATURE = "bound-stop-ack";
const FULL_ACCESS_TOOLS_FEATURE = "full-access-tools";
const IMAGES_FEATURE = "native-images";
const INSTRUCTIONS_FEATURE = "instruction-revisions";
export const PI_DURABLE_CODING_OFFER: PiDurableVersionOffer = {
  ...V1_OFFER,
  data: [
    {
      major: 1,
      minor: 7,
      features: [
        NATIVE_SESSIONS_FEATURE,
        TURN_DELIVERY_FEATURE,
        INSTANCE_MODELS_FEATURE,
        FULL_ACCESS_TOOLS_FEATURE,
        IMAGES_FEATURE,
        INSTRUCTIONS_FEATURE,
        BOUND_STOP_ACK_FEATURE,
      ],
    },
  ],
  requiredFeatures: [
    NATIVE_SESSIONS_FEATURE,
    TURN_DELIVERY_FEATURE,
    INSTANCE_MODELS_FEATURE,
    FULL_ACCESS_TOOLS_FEATURE,
    IMAGES_FEATURE,
    INSTRUCTIONS_FEATURE,
    BOUND_STOP_ACK_FEATURE,
  ],
};
