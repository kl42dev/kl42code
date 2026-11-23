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
import type { PiDurableVersionOffer } from "@t3tools/contracts/piDurableHost";

import { V1_OFFER } from "./management.ts";

export const INSTANCE_MODELS_FEATURE = "instance-models";
export const PI_DURABLE_CODING_OFFER: PiDurableVersionOffer = {
  ...V1_OFFER,
  data: [{ major: 1, minor: 2, features: [NATIVE_SESSIONS_FEATURE, INSTANCE_MODELS_FEATURE] }],
  requiredFeatures: [NATIVE_SESSIONS_FEATURE, INSTANCE_MODELS_FEATURE],
};
