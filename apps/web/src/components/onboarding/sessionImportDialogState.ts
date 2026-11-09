import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "../../rpc/atomRegistry";

export const sessionImportDialogOpenAtom = Atom.make(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("session-import:dialog-open"),
);

export function openSessionImportDialog() {
  appAtomRegistry.set(sessionImportDialogOpenAtom, true);
}
