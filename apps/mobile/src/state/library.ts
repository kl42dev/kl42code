import { createLibraryCommands } from "@t3tools/client-runtime/state/library";
import { connectionAtomRuntime } from "../connection/runtime";

export const library = createLibraryCommands(connectionAtomRuntime);
