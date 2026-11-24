import { EnvironmentId, ThreadId, type ThreadJumpKeybindingCommand } from "@t3tools/contracts";
import { useEffect, useEffectEvent } from "react";

export type HardwareKeyboardCommand =
  | ThreadJumpKeybindingCommand
  | "commandPalette"
  | "paletteNext"
  | "palettePrevious"
  | "paletteDismiss"
  | "newTask"
  | "focusSearch"
  | "back"
  | "files"
  | "terminal"
  | "review"
  | "copyThreadReference"
  | "toggleSidebar"
  | "cycleHost";

type CommandHandler = (command: HardwareKeyboardCommand) => boolean | void;

const handlers = new Map<HardwareKeyboardCommand, Set<CommandHandler>>();
const registrationListeners = new Set<() => void>();
let registrationVersion = 0;

export function useHardwareKeyboardCommand(
  command: HardwareKeyboardCommand | ReadonlyArray<HardwareKeyboardCommand>,
  handler: CommandHandler,
): void {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the handler in the module-level hardware keyboard command registry
  useEffect(() => {
    const commands = typeof command === "string" ? [command] : command;
    for (const command of commands) {
      const commandHandlers = handlers.get(command) ?? new Set<CommandHandler>();
      commandHandlers.add(handler);
      handlers.set(command, commandHandlers);
    }
    registrationVersion += 1;
    registrationListeners.forEach((listener) => listener());
    return () => {
      for (const command of commands) {
        const commandHandlers = handlers.get(command);
        commandHandlers?.delete(handler);
        if (commandHandlers?.size === 0) handlers.delete(command);
      }
      registrationVersion += 1;
      registrationListeners.forEach((listener) => listener());
    };
  }, [command, handler]);
}

export function getRegisteredHardwareKeyboardCommands(): ReadonlySet<HardwareKeyboardCommand> {
  return new Set(handlers.keys());
}

export function getHardwareKeyboardCommandRegistrationVersion(): number {
  return registrationVersion;
}

export function subscribeToHardwareKeyboardCommandRegistrations(listener: () => void): () => void {
  registrationListeners.add(listener);
  return () => registrationListeners.delete(listener);
}

export function dispatchHardwareKeyboardCommand(command: HardwareKeyboardCommand): boolean {
  const commandHandlers = handlers.get(command);
  if (!commandHandlers) return false;
  const handlersInRegistrationOrder = Array.from(commandHandlers);
  for (let index = handlersInRegistrationOrder.length - 1; index >= 0; index -= 1) {
    const handler = handlersInRegistrationOrder[index];
    if (!handler) continue;
    if (handler(command) !== false) return true;
  }
  return false;
}

export function parseActiveThreadPath(pathname: string): {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
} | null {
  const match = /^\/threads\/([^/]+)\/([^/]+)(?:\/|$)/.exec(pathname);
  if (!match?.[1] || !match[2]) return null;
  try {
    return {
      environmentId: EnvironmentId.make(decodeURIComponent(match[1])),
      threadId: ThreadId.make(decodeURIComponent(match[2])),
    };
  } catch {
    return null;
  }
}

export function nextEnvironmentId<T extends { readonly environmentId: string }>(
  environments: ReadonlyArray<T>,
  currentId: string | null,
): T["environmentId"] | null {
  if (environments.length < 2) return null;
  const index = environments.findIndex((environment) => environment.environmentId === currentId);
  return environments[(index + 1) % environments.length]?.environmentId ?? null;
}

export interface FocusedThreadTasksTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

interface FocusedThreadTasksRegistration {
  readonly target: FocusedThreadTasksTarget;
  readonly open: () => void;
}

const focusedThreadTasksOpeners: FocusedThreadTasksRegistration[] = [];
const focusedThreadTasksListeners = new Set<() => void>();
let focusedThreadTasksVersion = 0;

function notifyFocusedThreadTasksListeners() {
  focusedThreadTasksVersion += 1;
  focusedThreadTasksListeners.forEach((listener) => listener());
}

/** Registers a palette-only Tasks opener bound to a focused live thread; never adds a native keybinding. */
export function registerFocusedThreadTasksOpener(
  target: FocusedThreadTasksTarget,
  open: () => void,
): () => void {
  const entry: FocusedThreadTasksRegistration = { target, open };
  focusedThreadTasksOpeners.push(entry);
  notifyFocusedThreadTasksListeners();
  return () => {
    const index = focusedThreadTasksOpeners.lastIndexOf(entry);
    if (index >= 0) {
      focusedThreadTasksOpeners.splice(index, 1);
      notifyFocusedThreadTasksListeners();
    }
  };
}

export function hasFocusedThreadTasksOpener(target: FocusedThreadTasksTarget | null): boolean {
  if (target === null) return false;
  const active = focusedThreadTasksOpeners.at(-1);
  return (
    active !== undefined &&
    active.target.environmentId === target.environmentId &&
    active.target.threadId === target.threadId
  );
}

/** Opens Tasks only if the same `(environmentId, threadId)` remains focused when invoked. */
export function openFocusedThreadTasks(expected: FocusedThreadTasksTarget): boolean {
  const active = focusedThreadTasksOpeners.at(-1);
  if (
    active === undefined ||
    active.target.environmentId !== expected.environmentId ||
    active.target.threadId !== expected.threadId
  ) {
    return false;
  }
  active.open();
  return true;
}

export function getFocusedThreadTasksOpenerVersion(): number {
  return focusedThreadTasksVersion;
}

export function subscribeToFocusedThreadTasksOpeners(listener: () => void): () => void {
  focusedThreadTasksListeners.add(listener);
  return () => focusedThreadTasksListeners.delete(listener);
}

export function useFocusedThreadTasksOpener(
  target: FocusedThreadTasksTarget | null,
  open: () => void,
): void {
  const invoke = useEffectEvent(open);
  const environmentId = target?.environmentId ?? null;
  const threadId = target?.threadId ?? null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this focused thread's Tasks opener in the module-level palette registry
  useEffect(() => {
    if (environmentId === null || threadId === null) return;
    return registerFocusedThreadTasksOpener({ environmentId, threadId }, () => invoke());
  }, [environmentId, threadId]);
}
