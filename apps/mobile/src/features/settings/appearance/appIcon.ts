import { msg } from "gt-react-native";
import { m } from "../../../i18n/messages";
import { requireOptionalNativeModule } from "expo";
import Constants from "expo-constants";
import type { ImageSourcePropType } from "react-native";

interface AlternateAppIconsModule {
  readonly supportsAlternateIcons: boolean;
  getAppIconName(): string | null;
  setAlternateAppIcon(name: string | null): Promise<string | null>;
}

// Only private builds register icons with the native module; a dev client built earlier lacks it entirely.
const nativeModule = requireOptionalNativeModule<AlternateAppIconsModule>("ExpoAlternateAppIcons");
const configuredIcons: unknown = Constants.expoConfig?.extra?.alternateAppIcons;

export interface AppIconChoice {
  /** The native icon name, or null for the bundle icon. */
  readonly name: string | null;
  readonly label: string;
  readonly preview: ImageSourcePropType;
}

const ALTERNATE_ICON_CHOICES: ReadonlyArray<AppIconChoice> = [
  { name: "Kl42Dark", preview: require("../../../../assets/kl42/dark/AppIcon.png") },
  {
    name: "Kl42Colour",
    preview: require("../../../../assets/kl42/colour/AppIcon.png"),
  },
  { name: "Kl42Metal", preview: require("../../../../assets/kl42/metal/AppIcon.png") },
  { name: "Kl42Glass", preview: require("../../../../assets/kl42/glass/AppIcon.png") },
  { name: "Metal", preview: require("../../../../assets/app-icons/metal.png") },
  { name: "Glass", preview: require("../../../../assets/app-icons/glass.png") },
].map((icon) => ({ ...icon, label: icon.name.replace(/^Kl42/, "") }));

const available =
  nativeModule?.supportsAlternateIcons === true && Array.isArray(configuredIcons)
    ? ALTERNATE_ICON_CHOICES.filter((choice) => configuredIcons.includes(choice.name))
    : [];

export const APP_ICON_CHOICES: ReadonlyArray<AppIconChoice> =
  available.length > 0
    ? [
        {
          name: null,
          get label() {
            return m(msg("Default"));
          },
          preview:
            Constants.expoConfig?.extra?.appVariant === "kl42"
              ? require("../../../../assets/kl42/light/AppIcon.png")
              : require("../../../../assets/app-icons/default.png"),
        },
        ...available,
      ]
    : [];

export function readAppIconName(): string | null {
  return nativeModule?.getAppIconName() ?? null;
}

export async function setAppIconName(name: string | null): Promise<void> {
  await nativeModule?.setAlternateAppIcon(name);
}
