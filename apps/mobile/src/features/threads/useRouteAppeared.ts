import { useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { useLayoutEffect, useState } from "react";

/** True once the route's page is on screen, and from then on for whatever the route shows in place. */
export function useRouteAppeared(): boolean {
  const navigation = useNavigation<NativeStackNavigationProp<ReactNavigation.RootParamList>>();
  const [appeared, setAppeared] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the navigator's transition events, which tell when the native page appeared
  useLayoutEffect(() => {
    if (appeared) return;
    const finish = () => setAppeared(true);
    // A page shown without a transition sends no event.
    const fallback = setTimeout(finish, 1_000);
    const removeStart = navigation.addListener("transitionStart", ({ data }) => {
      if (!data.closing) clearTimeout(fallback);
    });
    const removeEnd = navigation.addListener("transitionEnd", ({ data }) => {
      if (!data.closing) finish();
    });
    return () => {
      clearTimeout(fallback);
      removeStart();
      removeEnd();
    };
  }, [appeared, navigation]);
  return appeared;
}
