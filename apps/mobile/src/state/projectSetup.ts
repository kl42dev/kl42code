import { createProjectSetupCommands } from "@t3tools/client-runtime/state/projectSetup";

import { connectionAtomRuntime } from "../connection/runtime";

export const projectSetup = createProjectSetupCommands(connectionAtomRuntime);
