import type { PiDurableVersionOffer } from "@t3tools/contracts/piDurableHost";
import pin from "../../runtime/pin.json" with { type: "json" };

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
export const ADMISSION_FINGERPRINTS_FEATURE = "admission-fingerprints";
export const DURABLE_DELIVERY_FEATURE = "durable-delivery-v1";
export const CURRENT_RUN_ONLY_FEATURE = pin.currentRunOnly.feature;
export const NATIVE_SESSION_OFFER: PiDurableVersionOffer = {
  ...V1_OFFER,
  data: [
    {
      major: 1,
      minor: 3,
      features: [
        NATIVE_SESSIONS_FEATURE,
        TURN_DELIVERY_FEATURE,
        ADMISSION_FINGERPRINTS_FEATURE,
        DURABLE_DELIVERY_FEATURE,
      ],
    },
  ],
  requiredFeatures: [ADMISSION_FINGERPRINTS_FEATURE],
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
      minor: 8,
      features: [
        NATIVE_SESSIONS_FEATURE,
        TURN_DELIVERY_FEATURE,
        INSTANCE_MODELS_FEATURE,
        FULL_ACCESS_TOOLS_FEATURE,
        IMAGES_FEATURE,
        INSTRUCTIONS_FEATURE,
        BOUND_STOP_ACK_FEATURE,
        ADMISSION_FINGERPRINTS_FEATURE,
        DURABLE_DELIVERY_FEATURE,
        CURRENT_RUN_ONLY_FEATURE,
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
    ADMISSION_FINGERPRINTS_FEATURE,
  ],
};
