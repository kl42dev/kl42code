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
