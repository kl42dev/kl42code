import { useGT } from "gt-react-native";
import { useState } from "react";
import { Alert, Image, View } from "react-native";

import { ListChoiceRow as SettingsChoiceRow } from "../../../../components/ui/ListChoiceRow";
import { SettingsSection } from "../../components/SettingsSection";
import { APP_ICON_CHOICES, readAppIconName, setAppIconName } from "../appIcon";

export function AppIconAppearanceSection() {
  const gt = useGT();
  const [current, setCurrent] = useState(readAppIconName);
  const [pending, setPending] = useState(false);

  const choose = (name: string | null) => {
    if (name === current) return;
    setPending(true);
    void setAppIconName(name)
      .catch((error: unknown) => {
        Alert.alert(
          gt("Couldn't change the app icon"),
          error instanceof Error ? error.message : "",
        );
      })
      .finally(() => {
        setCurrent(readAppIconName());
        setPending(false);
      });
  };

  return (
    <SettingsSection title={gt("App icon")}>
      <View accessibilityRole="radiogroup">
        {APP_ICON_CHOICES.map((choice, index) => (
          <SettingsChoiceRow
            key={choice.label}
            label={choice.label}
            leading={
              <Image
                accessibilityIgnoresInvertColors
                source={choice.preview}
                className="size-8 rounded-lg"
              />
            }
            disabled={pending}
            selected={current === choice.name}
            onPress={() => choose(choice.name)}
            separated={index > 0}
          />
        ))}
      </View>
    </SettingsSection>
  );
}
