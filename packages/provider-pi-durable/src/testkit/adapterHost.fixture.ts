import { serveHost } from "../host/main.ts";
import { PI_DURABLE_CODING_OFFER } from "../protocol/session.ts";
import type { HostLaunchInput } from "../server/hostSupervisor.ts";
import { offlineRuntime } from "./nativeFixture.ts";

const input: HostLaunchInput = JSON.parse(process.argv[2] ?? "");
const native = await offlineRuntime(["Fixture answer.", "Second fixture answer."]);
const host = await serveHost(input, {
  native,
  offer: { management: [1], data: PI_DURABLE_CODING_OFFER.data },
});
process.once("SIGTERM", host.stop);
await host.finished;
