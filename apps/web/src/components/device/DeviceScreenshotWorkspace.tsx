import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  createDeviceScreenshotPreview,
  type DeviceScreenshotPreviewState,
  DeviceScreenshotError,
  fetchDeviceScreenshotPng,
} from "@t3tools/client-runtime/device/screenshot";
import type { DeviceSummary, EnvironmentId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { Camera, RefreshCw, Smartphone, Unplug, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { m } from "~/i18n/messages";
import { refreshDeviceHubAccess, useDeviceHubAccess } from "~/state/device";

const isDeviceScreenshotError = Schema.is(DeviceScreenshotError);

type Preview = ReturnType<typeof createDeviceScreenshotPreview<string>>;

/**
 * A physical iPhone has no stream or simulator controls here: the agent drives it
 * through AgentDevice, and the user sees its screen only by asking for a screenshot.
 * Mount one per thread session so an image never outlives the session it was taken in.
 */
export function DeviceScreenshotWorkspace(props: {
  environmentId: EnvironmentId;
  device: DeviceSummary;
  hostLabel: string;
  visible: boolean;
  detaching: boolean;
  onClose: () => void;
  onDetach: () => void;
}) {
  const gt = useGT();
  const access = useDeviceHubAccess(props.environmentId, props.device.hostId);
  const [shot, setShot] = useState<DeviceScreenshotPreviewState<string>>({
    image: null,
    pending: false,
    error: null,
  });
  const preview = useRef<Preview | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns object URLs and the capture in flight, which must end with the panel
  useEffect(() => {
    const created = createDeviceScreenshotPreview<string>({
      toImage: (png) => URL.createObjectURL(new Blob([png], { type: "image/png" })),
      release: (url) => URL.revokeObjectURL(url),
      onChange: setShot,
    });
    preview.current = created;
    return () => {
      created.dispose();
      preview.current = null;
    };
  }, []);

  const capture = () => {
    if (!access || !props.visible) return;
    preview.current?.capture((signal) =>
      fetchDeviceScreenshotPng(
        { access, platform: props.device.platform, deviceId: props.device.id },
        signal,
      ).catch((cause: unknown) => {
        if (isDeviceScreenshotError(cause) && cause.status === 401)
          refreshDeviceHubAccess(props.environmentId);
        throw cause;
      }),
    );
  };
  const error =
    shot.error === null
      ? null
      : (thrownErrorMessage(shot.error, m) ?? gt("Screenshot capture failed. Try again."));

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b px-3 py-2">
        <Smartphone className="size-4 shrink-0 text-muted-foreground" />
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-sm font-medium text-foreground">{props.device.name}</span>
          <span className="truncate text-xs text-muted-foreground">
            {`${gt("Physical iPhone")} · ${props.hostLabel} · ${props.device.version}`}
          </span>
        </div>
        <Button
          variant="outline"
          size="sm"
          disabled={!access || shot.pending || props.detaching}
          onClick={capture}
        >
          {shot.pending ? <Spinner size="xs" /> : shot.image ? <RefreshCw /> : <Camera />}
          {shot.pending
            ? gt("Capturing screenshot")
            : shot.image
              ? gt("Refresh screenshot")
              : gt("Take screenshot")}
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={gt("Detach device")}
          title={gt("Detach device")}
          disabled={props.detaching}
          onClick={props.onDetach}
        >
          {props.detaching ? <Spinner size="xs" /> : <Unplug />}
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={gt("Close device panel")}
          title={gt("Close device panel")}
          onClick={props.onClose}
        >
          <X />
        </Button>
      </div>
      {error ? (
        <p role="alert" className="px-3 py-2 text-xs text-destructive">
          {error}
        </p>
      ) : null}
      <div className="scrollbar-gutter-both flex min-h-0 flex-1 items-center justify-center overflow-auto p-4">
        {shot.image ? (
          <img
            src={shot.image}
            alt={gt("Screenshot of {name}", { name: props.device.name })}
            className="max-h-full max-w-full rounded-lg border object-contain"
          />
        ) : (
          <p className="max-w-sm text-center text-sm text-muted-foreground">
            {gt(
              "A physical iPhone has no live view. Take a screenshot to see its screen; agents control it through AgentDevice.",
            )}
          </p>
        )}
      </div>
    </div>
  );
}
