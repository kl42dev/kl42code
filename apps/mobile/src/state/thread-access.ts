import { bindExpectedThreadAccess } from "@t3tools/client-runtime/operations";

import { appAtomRegistry } from "./atom-registry";

export const getThreadAccessMode = bindExpectedThreadAccess(appAtomRegistry);
