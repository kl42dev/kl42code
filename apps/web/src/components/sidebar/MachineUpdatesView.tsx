import { useDesktopUpdateState } from "../../state/desktopUpdate";
import {
  getDesktopUpdateDownloadedVersion,
  resolveDesktopUpdateButtonAction,
} from "../desktopUpdate.logic";
import { downloadLocalUpdate, installLocalUpdate } from "./SidebarUpdatePill";
import { UpdateEverythingDialog } from "./UpdateEverythingDialog";
import { setMachineUpdatesOpen, useMachineUpdatesOpen } from "./updateEverythingRun";
import { type LocalInstall, useUpdateEverything } from "./useUpdateEverything";

/** The one update view. It lives above the routes, so Settings and the composer open the same one
 * and it survives the control that opened it. */
export function MachineUpdatesView() {
  const open = useMachineUpdatesOpen();
  const state = useDesktopUpdateState();
  const action = state ? resolveDesktopUpdateButtonAction(state) : "none";
  const everything = useUpdateEverything(
    state && action !== "none" ? getDesktopUpdateDownloadedVersion(state) : null,
  );
  const localInstall = (): LocalInstall | null => {
    const bridge = window.desktopBridge;
    if (!bridge || action === "none") return null;
    return {
      ...(action === "download"
        ? {
            download: (reportError) =>
              downloadLocalUpdate(bridge, { notifyDownloaded: false, reportError }),
          }
        : {}),
      install: (reportError) => installLocalUpdate(bridge, reportError),
    };
  };
  return (
    <UpdateEverythingDialog
      open={open}
      onOpenChange={setMachineUpdatesOpen}
      rows={everything.machineRows}
      onStart={(row) => everything.start(row, localInstall())}
    />
  );
}
