import { requireNativeView, requireOptionalNativeModule } from "expo";
import type { ReactNode } from "react";
import type { NativeSyntheticEvent, ViewProps } from "react-native";

const controls = requireOptionalNativeModule<{
  readonly restoreTaskAccessibilityFocus?: (
    previous: number,
    candidates: ReadonlyArray<number>,
  ) => Promise<void>;
}>("T3NativeControls");

const Scope =
  typeof controls?.restoreTaskAccessibilityFocus === "function"
    ? requireNativeView<
        ViewProps & {
          readonly onFocusChanged: (
            event: NativeSyntheticEvent<{ readonly tags: ReadonlyArray<number> }>,
          ) => void;
        }
      >("T3NativeControls", "TaskFocusScope")
    : null;

export function NativeTaskFocusScope(props: {
  readonly children: ReactNode;
  readonly onFocusChanged: (tags: ReadonlyArray<number>) => void;
}) {
  return Scope ? (
    <Scope onFocusChanged={(event) => props.onFocusChanged(event.nativeEvent.tags)}>
      {props.children}
    </Scope>
  ) : (
    props.children
  );
}

export function restoreTaskAccessibilityFocus(previous: number, candidates: ReadonlyArray<number>) {
  return controls?.restoreTaskAccessibilityFocus?.(previous, candidates);
}
