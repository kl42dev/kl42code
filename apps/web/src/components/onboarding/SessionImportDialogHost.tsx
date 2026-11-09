import { useAtomValue } from "@effect/atom-react";
import { lazy, Suspense } from "react";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { sessionImportDialogOpenAtom } from "./sessionImportDialogState";

const SessionImportDialog = lazy(() => import("./SessionImportDialog"));

export function SessionImportDialogHost() {
  const open = useAtomValue(sessionImportDialogOpenAtom);
  return open ? (
    <Suspense>
      <SessionImportDialog
        onClose={() => appAtomRegistry.set(sessionImportDialogOpenAtom, false)}
      />
    </Suspense>
  ) : null;
}
