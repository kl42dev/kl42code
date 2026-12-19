import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  createDeviceScreenshotPreview,
  type DeviceScreenshotPreviewState,
  DeviceScreenshotError,
  fetchDeviceScreenshotPng,
} from "@t3tools/client-runtime/device/screenshot";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Base64 from "effect/encoding/Base64";
import { Image } from "expo-image";
import { useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";

import { Button } from "../../components/ui/Button";
import { AppText } from "../../components/ui/AppText";
import { m } from "../../i18n/messages";
import { uuidv4 } from "../../lib/uuid";
import { useDeviceHubAccess } from "../../state/device";
import type { ThreadDevicePreview } from "./threadDevicePreviews";

const isDeviceScreenshotError = Schema.is(DeviceScreenshotError);

type Preview = ReturnType<typeof createDeviceScreenshotPreview<string>>;

/**
 * A physical iPhone has no stream here: the agent drives it through AgentDevice,
 * and the user sees its screen only by asking for a screenshot. The image lives
 * in memory only, and a remount per session drops it.
 */
export function DeviceScreenshotPreview(props: {
  readonly environmentId: EnvironmentId;
  readonly preview: ThreadDevicePreview;
  readonly topInset: number;
  readonly bottomInset: number;
}) {
  const gt = useGT();
  const { session } = props.preview;
  const [viewer] = useState(uuidv4);
  const {
    access,
    error: accessError,
    refresh,
  } = useDeviceHubAccess(props.environmentId, session.hostId, viewer);
  const [shot, setShot] = useState<DeviceScreenshotPreviewState<string>>({
    image: null,
    pending: false,
    error: null,
  });
  const preview = useRef<Preview | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns the capture in flight, which must end with the screen
  useEffect(() => {
    const created = createDeviceScreenshotPreview<string>({
      toImage: (png) => `data:image/png;base64,${Base64.encode(png)}`,
      release: () => undefined,
      onChange: setShot,
    });
    preview.current = created;
    return () => {
      created.dispose();
      preview.current = null;
    };
  }, []);

  const capture = () => {
    if (!access) return;
    preview.current?.capture((signal) =>
      fetchDeviceScreenshotPng(
        { access, platform: session.platform, deviceId: session.deviceId },
        signal,
      ).catch((cause: unknown) => {
        if (isDeviceScreenshotError(cause) && cause.status === 401) refresh();
        throw cause;
      }),
    );
  };
  const error =
    accessError ??
    (shot.error === null
      ? null
      : (thrownErrorMessage(shot.error, m) ?? gt("Screenshot capture failed. Try again.")));

  return (
    <View
      className="flex-1 gap-3 px-4"
      style={{ paddingTop: props.topInset, paddingBottom: props.bottomInset }}
    >
      <AppText numberOfLines={1} className="text-center text-xs text-foreground-muted">
        {[gt("Physical iPhone"), props.preview.description].filter(Boolean).join(" · ")}
      </AppText>
      <View className="flex-1 items-center justify-center">
        {access && shot.image ? (
          <Image
            source={{ uri: shot.image }}
            cachePolicy="none"
            contentFit="contain"
            accessibilityLabel={gt("Screenshot of {name}", { name: props.preview.name })}
            style={{ width: "100%", height: "100%" }}
          />
        ) : (
          <AppText className="max-w-sm text-center text-sm text-foreground-muted">
            {gt(
              "A physical iPhone has no live view. Take a screenshot to see its screen; agents control it through AgentDevice.",
            )}
          </AppText>
        )}
      </View>
      {error ? (
        <AppText
          selectable
          accessibilityRole="alert"
          className="text-center text-sm text-danger-foreground"
        >
          {error}
        </AppText>
      ) : null}
      <View className="items-center">
        {accessError ? (
          <Button label={gt("Retry")} tone="secondary" onPress={refresh} />
        ) : (
          <Button
            label={
              shot.pending
                ? gt("Capturing screenshot")
                : shot.image
                  ? gt("Refresh screenshot")
                  : gt("Take screenshot")
            }
            icon={shot.image ? "arrow.clockwise" : "camera"}
            tone="secondary"
            loading={shot.pending}
            disabled={!access}
            onPress={capture}
          />
        )}
      </View>
    </View>
  );
}
