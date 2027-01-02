import { createThreadPingEnvironmentAtoms } from "@t3tools/client-runtime/state/threadPings";

import { connectionAtomRuntime } from "../connection/runtime";

export const threadPingEnvironment = createThreadPingEnvironmentAtoms(connectionAtomRuntime);
