import { runHostEntry } from "../src/host/main.ts";
import { PI_DURABLE_CODING_OFFER } from "../src/protocol/session.ts";

import pin from "./pin.json" with { type: "json" };

const [data] = PI_DURABLE_CODING_OFFER.data;
if (
  process.versions.node !== pin.node ||
  PI_DURABLE_CODING_OFFER.management[0] !== pin.protocol.management ||
  data?.major !== pin.protocol.data.major ||
  data.minor !== pin.protocol.data.minor
) {
  process.exitCode = 1;
} else {
  await runHostEntry();
}
