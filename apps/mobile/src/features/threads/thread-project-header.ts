import type { AppBarAction, AppBarMenu } from "../../components/ui/AppBar.types";

/**
 * Android puts Project settings in the bar's More menu, which every Android thread bar has room
 * for; iOS gives it a Project menu, which the iPhone Duo bar folds into its More menu.
 */
export function threadProjectHeaderItems(
  platform: string,
  input: {
    readonly title: string;
    readonly settingsLabel: string;
    readonly projectLabel: string;
    /** Names the checkout when the project has several; empty otherwise. */
    readonly checkoutLabel: string;
    readonly onOpenSettings: () => void;
  },
): { readonly menu: AppBarMenu | null; readonly action: AppBarAction | null } {
  if (platform === "android") {
    return {
      menu: null,
      action: {
        accessibilityLabel: input.settingsLabel,
        icon: "folder.badge.gearshape",
        subtitle: [input.projectLabel, input.checkoutLabel].filter(Boolean).join(" · "),
        overflowOnly: true,
        onPress: input.onOpenSettings,
      },
    };
  }
  return {
    action: null,
    menu: {
      title: input.title,
      status: input.projectLabel,
      icon: "folder.badge.gearshape",
      separateBackground: false,
      items: [
        {
          id: "project-name",
          title: input.projectLabel,
          subtitle: input.checkoutLabel || undefined,
          icon: "folder",
          disabled: true,
          onPress: () => {},
        },
        {
          id: "project-settings",
          title: input.settingsLabel,
          icon: "gearshape",
          onPress: input.onOpenSettings,
        },
      ],
    },
  };
}
