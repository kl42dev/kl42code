import type {
  PreviewAutomationHostCapabilities,
  PreviewAutomationOperation,
  PreviewAutomationStatus,
  WsurfPreviewHostAccess,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import type { HostBridgeCapabilities, HostBridgeOwner, HostBridgeTab } from "./HostBridgeClient.ts";

/** What T3 last learned about one thread's Agent Micro Window. WSurf stays the authority. */
export interface WsurfThreadControl {
  /** Null until a reply or event names it; snapshot and action replies do not. */
  readonly windowId: string | null;
  readonly tabId: string | null;
  readonly owner: HostBridgeOwner;
  /** WSurf's current window generation, from replies and `ownerChanged`. */
  readonly generation: number;
  /** The generation the agent last observed through status, open or snapshot. */
  readonly observedGeneration: number;
  readonly tabs: ReadonlyArray<HostBridgeTab>;
}

/** A request this backend cannot serve; the message tells the agent what to do instead. */
export class WsurfUnsupportedInput extends Schema.TaggedError<WsurfUnsupportedInput>()(
  "WsurfUnsupportedInput",
  { message: Schema.String },
) {}

const unsupported = (message: string) => new WsurfUnsupportedInput({ message });

/** Reads that show the agent the window's current state, so they re-sync its generation. */
export const isObserving = (operation: PreviewAutomationOperation, input: unknown) =>
  operation === "status" ||
  operation === "snapshot" ||
  (operation === "open" && asRecord(input).url === undefined);

const ACT_OPERATIONS: ReadonlySet<PreviewAutomationOperation> = new Set([
  "click",
  "type",
  "hover",
  "select",
  "drag",
  "press",
  "scroll",
]);

const BRIDGE_OPERATIONS: Partial<Record<PreviewAutomationOperation, string>> = {
  status: "status",
  open: "open",
  navigate: "navigate",
  snapshot: "snapshot",
  evaluate: "evaluate",
  waitFor: "wait_for",
  resize: "resize",
  setColorScheme: "set_appearance",
  dialog: "dialog",
  close: "close",
};

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const optional = <K extends string, V>(key: K, value: V | undefined) =>
  value === undefined ? {} : ({ [key]: value } as { [P in K]: V });

const pointerTarget = (operation: string, input: Record<string, unknown>) => {
  if (input.x !== undefined || input.y !== undefined) {
    throw unsupported(
      `WSurf Micro Window ${operation} needs a locator or selector from preview_snapshot, not coordinates.`,
    );
  }
  return {
    ...optional("locator", input.locator as string | undefined),
    ...optional("selector", input.selector as string | undefined),
  };
};

const actParams = (
  action: PreviewAutomationOperation,
  input: Record<string, unknown>,
): Record<string, unknown> => {
  switch (action) {
    case "click":
      if ((input.button ?? "left") !== "left" || (input.clickCount ?? 1) !== 1) {
        throw unsupported(
          "WSurf Micro Window supports single left clicks only. Omit button and clickCount.",
        );
      }
      return pointerTarget("click", input);
    case "hover":
      return pointerTarget("hover", input);
    case "type":
      if (input.clear === true) {
        throw unsupported(
          "WSurf Micro Window cannot clear a field before typing. Select its text with preview_act press first.",
        );
      }
      return { ...pointerTarget("type", input), text: input.text };
    case "select": {
      const values = Array.isArray(input.values) ? input.values : [];
      if (values.length !== 1) {
        throw unsupported("WSurf Micro Window selects exactly one value.");
      }
      return { ...pointerTarget("select", input), option: values[0] };
    }
    case "drag":
      return { source: input.source, target: input.target };
    case "press":
      return { key: input.key, ...optional("modifiers", input.modifiers) };
    case "scroll":
      return {
        ...pointerTarget("scroll", input),
        ...optional("deltaX", input.deltaX),
        ...optional("deltaY", input.deltaY),
      };
    default:
      throw unsupported(`WSurf Micro Window does not support ${action}.`);
  }
};

/** Loopback dev servers are reachable from WSurf because the bridge only exists on this machine. */
const navigateUrl = (input: Record<string, unknown>): string => {
  if (typeof input.url === "string") return input.url;
  const target = asRecord(input.target);
  if (target.kind === "url" && typeof target.url === "string") return target.url;
  const protocol = target.protocol === "https" ? "https" : "http";
  const path = typeof target.path === "string" ? target.path : "/";
  return `${protocol}://localhost:${String(target.port)}${path.startsWith("/") ? path : `/${path}`}`;
};

/** The `invokePreview` operation and params for one T3 preview request. */
export const toInvokePreview = (
  operation: PreviewAutomationOperation,
  rawInput: unknown,
  access: WsurfPreviewHostAccess,
): { readonly operation: string; readonly params: Record<string, unknown> } => {
  const input = asRecord(rawInput);
  if (ACT_OPERATIONS.has(operation)) {
    return { operation: "act", params: { action: operation, ...actParams(operation, input) } };
  }
  switch (operation) {
    case "open":
      if (input.profileId !== undefined) {
        throw unsupported(
          "WSurf Micro Window uses WSurf's own profile. Omit profileId, or turn off the WSurf preview host to use T3 browser profiles.",
        );
      }
      return {
        operation: "open",
        params: {
          ...optional("url", input.url),
          ...optional("open", input.open),
          ...optional("reuseExistingTab", input.reuseExistingTab),
          access,
        },
      };
    case "navigate":
      return {
        operation: "navigate",
        params: {
          url: navigateUrl(input),
          ...optional("readiness", input.readiness),
          ...optional("timeoutMs", input.timeoutMs),
        },
      };
    case "snapshot":
      return { operation: "snapshot", params: { includeImage: input.pixelsRequired !== false } };
    case "evaluate":
      if (input.awaitPromise === false) {
        throw unsupported(
          "WSurf Micro Window always awaits a returned promise. Omit awaitPromise.",
        );
      }
      return { operation: "evaluate", params: { expression: input.expression } };
    case "waitFor": {
      const element = (input.locator ?? input.selector) as string | undefined;
      const conditions = [input.urlIncludes, element, input.text].filter((c) => c !== undefined);
      if (conditions.length > 1) {
        throw unsupported(
          "WSurf Micro Window waits for one condition at a time. Call preview_wait_for once per condition.",
        );
      }
      return {
        operation: "wait_for",
        params: {
          ...optional("timeoutMs", input.timeoutMs),
          ...(typeof input.urlIncludes === "string"
            ? { urlIncludes: input.urlIncludes }
            : element !== undefined
              ? { condition: "elementVisible", value: element }
              : { text: input.text }),
        },
      };
    }
    case "resize":
      if (input.mode !== "freeform") {
        throw unsupported(
          "WSurf Micro Window resizes to an exact size only. Use mode 'freeform' with width and height.",
        );
      }
      return { operation: "resize", params: { width: input.width, height: input.height } };
    case "setColorScheme":
      return { operation: "set_appearance", params: { colorScheme: input.colorScheme } };
    case "dialog":
      return {
        operation: "dialog",
        params: { accept: input.accept, ...optional("promptText", input.promptText) },
      };
    case "status":
    case "close":
      return { operation: BRIDGE_OPERATIONS[operation]!, params: {} };
    default:
      throw unsupported(
        `WSurf Micro Window does not support ${operation}. Turn off the WSurf preview host in Settings to use T3's browser for it.`,
      );
  }
};

export const toHostCapabilities = (
  host: HostBridgeCapabilities,
  window: unknown,
): PreviewAutomationHostCapabilities => {
  const reported = asRecord(window);
  return {
    pointer: reported.pointer === true,
    backgroundPointer: reported.backgroundPointer === true || host.backgroundPointer,
    vaultLoginPrompt: host.vaultLoginPrompt,
    engines: Array.isArray(reported.engines)
      ? reported.engines.filter((engine): engine is string => typeof engine === "string")
      : host.engines,
  };
};

const stringOrNull = (value: unknown) => (typeof value === "string" ? value : null);

export const emptyStatus = (capabilities: PreviewAutomationHostCapabilities) =>
  ({
    available: true,
    visible: false,
    tabId: null,
    url: null,
    title: null,
    loading: false,
    backend: "wsurf-micro",
    mcpAllowed: true,
    capabilities,
  }) satisfies PreviewAutomationStatus;

/** A status, open or navigate reply as `PreviewAutomationStatus`, with ownership from `control`. */
export const toStatus = (
  result: Record<string, unknown>,
  control: WsurfThreadControl | undefined,
  capabilities: PreviewAutomationHostCapabilities,
): PreviewAutomationStatus => {
  const viewport = asRecord(result.viewport);
  const dialog = asRecord(result.pendingDialog);
  const tabId = stringOrNull(result.tabId) ?? control?.tabId ?? null;
  const owner = control?.owner ?? "agent";
  return {
    ...emptyStatus(capabilities),
    visible: tabId !== null,
    tabId,
    url: stringOrNull(result.url),
    title: stringOrNull(result.title),
    loading: result.loading === true,
    ...(control
      ? {
          control: { owner, ownedByCaller: owner === "agent", generation: control.generation },
        }
      : {}),
    dialog:
      typeof dialog.message === "string"
        ? {
            type: typeof dialog.type === "string" ? dialog.type : "alert",
            message: dialog.message,
            defaultValue: "",
          }
        : null,
    ...(Number.isInteger(viewport.width) &&
    Number.isInteger(viewport.height) &&
    (viewport.width as number) > 0 &&
    (viewport.height as number) > 0
      ? { viewport: { width: viewport.width as number, height: viewport.height as number } }
      : {}),
    ...(control && control.tabs.length > 0
      ? {
          // Take Over and Hand Back apply to the whole window.
          tabs: control.tabs.map((tab) => ({
            tabId: tab.tabId,
            url: tab.url ?? null,
            owner,
            ownedByCaller: owner === "agent",
          })),
        }
      : {}),
  };
};

/** The reply in the shape the preview tool for `operation` returns. */
export const toToolResult = (
  operation: PreviewAutomationOperation,
  result: Record<string, unknown>,
  input: unknown,
): unknown => {
  switch (operation) {
    case "snapshot": {
      const viewport = asRecord(result.viewport);
      const width = Number.isInteger(viewport.width) ? (viewport.width as number) : 0;
      const height = Number.isInteger(viewport.height) ? (viewport.height as number) : 0;
      const pixels =
        typeof result.imageBase64 === "string" && result.imageMimeType === "image/png"
          ? { mimeType: "image/png" as const, data: result.imageBase64 }
          : {};
      return {
        tabId: stringOrNull(result.tabId),
        url: stringOrNull(result.url) ?? "",
        title: stringOrNull(result.title) ?? "",
        loading: result.loading === true,
        visibleText: typeof result.page === "string" ? result.page : "",
        accessibilityTree: result.accessibilityTree ?? null,
        consoleEntries: [],
        networkEntries: [],
        actionTimeline: [],
        screenshot: { ...pixels, width, height },
      };
    }
    case "evaluate":
      return result.value ?? null;
    case "resize": {
      const width = result.width as number;
      const height = result.height as number;
      const requested = asRecord(input);
      return {
        tabId: result.tabId,
        setting: { _tag: "freeform", width: requested.width, height: requested.height },
        ...(Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0
          ? { viewport: { width, height } }
          : {}),
      };
    }
    case "setColorScheme":
      return { tabId: result.tabId, colorScheme: result.colorScheme };
    case "close":
      return result.windowClosed === true ? { tabId: null } : {};
    default:
      return typeof result.tabId === "string" ? { tabId: result.tabId } : {};
  }
};
