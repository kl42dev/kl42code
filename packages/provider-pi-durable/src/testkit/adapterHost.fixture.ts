import { serveHost } from "../host/main.ts";
import { makeImageRuntime } from "../host/images.ts";
import { PI_DURABLE_CODING_OFFER } from "../protocol/session.ts";
import type { HostLaunchInput } from "../server/hostSupervisor.ts";
import { offlineRuntime } from "./nativeFixture.ts";

const input: HostLaunchInput = JSON.parse(process.argv[2] ?? "");
const finish = Promise.withResolvers<string>();
const firstAnswer = () => {
  if (process.argv[3] !== "hold-first") return "Fixture answer.";
  process.once("message", () => finish.resolve("Fixture answer."));
  process.send?.("model-entered");
  return finish.promise;
};
const native = await offlineRuntime([
  firstAnswer,
  "Second fixture answer.",
  "Third fixture answer.",
  "Fourth fixture answer.",
]);
const images = makeImageRuntime(input.paths.stateDir);
const host = await serveHost(input, {
  native: { ...native, images },
  offer: { management: [1], data: PI_DURABLE_CODING_OFFER.data },
});
process.once("SIGTERM", host.stop);
await host.finished;
