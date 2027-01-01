import { bindExpectedThreadAccess } from "@t3tools/client-runtime/operations";
import { AtomRegistry } from "effect/reactivity";

import {
  disposeOnFoundationReplace,
  type FoundationHotModule,
} from "../lib/foundation-fast-refresh";

declare const module: { readonly hot?: FoundationHotModule } | undefined;

export const appAtomRegistry = AtomRegistry.make();
export const getThreadAccessMode = bindExpectedThreadAccess(appAtomRegistry);

disposeOnFoundationReplace(typeof module === "undefined" ? undefined : module.hot, () =>
  appAtomRegistry.dispose(),
);
