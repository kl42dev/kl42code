import { acquireHostOwnership } from "../host/ownership.ts";
import { makeNativeSessions } from "../host/sessions.ts";
import { V1_OFFER } from "../protocol/management.ts";
import type { HostLaunchInput } from "../server/hostSupervisor.ts";
import { fixtureInput, fixtureStorageId, offlineRuntime } from "./nativeFixture.ts";

const input: HostLaunchInput = JSON.parse(process.argv[2] ?? "");
const reached = Promise.withResolvers<void>();
const blocked = Promise.withResolvers<string>();
process.once("disconnect", () => blocked.resolve("Fixture disconnected."));
const runtime = await offlineRuntime([
  () => {
    reached.resolve();
    return blocked.promise;
  },
]);
const owner = acquireHostOwnership(input, V1_OFFER);
const sessions = makeNativeSessions(owner, runtime);
try {
  const { binding } = await sessions.create(fixtureStorageId);
  await sessions.configure(binding, runtime.model);
  await sessions.submit(binding, fixtureInput);
  await reached.promise;
  process.send?.(binding);
  await blocked.promise;
} finally {
  await sessions.interruptAndClose();
  owner.release();
}
