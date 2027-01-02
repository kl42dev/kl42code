import { bindExpectedThreadAccess } from "@t3tools/client-runtime/operations";

import { appAtomRegistry } from "../rpc/atomRegistry";

export const getThreadAccessMode = bindExpectedThreadAccess(appAtomRegistry);
