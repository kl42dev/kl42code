import { useGT, msg, useMessages } from "gt-react";
import type { DesktopAppIcon } from "@t3tools/contracts";
import { useState } from "react";

import {
  desktopAppIconStateAtom,
  getDesktopAppIconBridge,
  refreshDesktopAppIconState,
} from "~/state/desktopAppIcon";
import { useEnvironmentQuery } from "~/state/query";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { stackedThreadToast, toastManager } from "../ui/toast";
import defaultIconUrl from "./app-icons/default.png";
import glassIconUrl from "./app-icons/glass.png";
import metalIconUrl from "./app-icons/metal.png";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const APP_ICONS: Record<DesktopAppIcon, { readonly label: string; readonly url: string }> = {
  default: { label: msg("Default"), url: defaultIconUrl },
  metal: { label: msg("Metal"), url: metalIconUrl },
  glass: { label: msg("Glass"), url: glassIconUrl },
};

function AppIconOption({ icon }: { readonly icon: DesktopAppIcon }) {
  const resolve = useMessages();
  return (
    <span className="flex items-center gap-2">
      <img alt="" src={APP_ICONS[icon].url} className="size-4 shrink-0" />
      {resolve(APP_ICONS[icon].label)}
    </span>
  );
}

export function DesktopAppIconSettingsRow() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const bridge = getDesktopAppIconBridge();
  const { data: state } = useEnvironmentQuery(bridge ? desktopAppIconStateAtom : null);
  const [pending, setPending] = useState(false);

  if (!bridge || !state || state.available.length === 0) return null;
  const choices: ReadonlyArray<DesktopAppIcon> = ["default", ...state.available];

  const choose = (icon: DesktopAppIcon) => {
    if (icon === state.selected || pending) return;
    setPending(true);
    void bridge
      .setAppIcon(icon)
      .then(refreshDesktopAppIconState)
      .catch((error: unknown) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Could not change the app icon"),
            description: error instanceof Error ? error.message : gt("Something went wrong."),
          }),
        );
      })
      .finally(() => setPending(false));
  };

  return (
    <SettingsRow
      {...searchableSetting("app-icon")}
      description={gt("The icon in the Dock or taskbar while T3 Code runs.")}
      control={
        <Select
          value={state.selected}
          onValueChange={(value) => {
            const icon = choices.find((choice) => choice === value);
            if (icon) choose(icon);
          }}
        >
          <SelectTrigger
            size="sm"
            className="w-full sm:w-40"
            aria-label={gt("App icon")}
            disabled={pending}
          >
            <SelectValue>
              <AppIconOption icon={state.selected} />
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {choices.map((icon) => (
              <SelectItem hideIndicator key={icon} value={icon}>
                <AppIconOption icon={icon} />
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}
