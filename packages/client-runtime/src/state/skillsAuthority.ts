import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  isManagedSettingPath,
  sessionGrantsScope,
  type AuthSessionState,
  type EnvironmentId,
  type ServerConfig,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { EnvironmentRegistry } from "../connection/registry.ts";
import type { RpcSession } from "../rpc/session.ts";
import type { SkillsResolvedLaunch } from "../skillsManager.ts";
import type { createLibraryCommands } from "./library.ts";
import type { createServerEnvironmentAtoms } from "./server.ts";
import type { createThreadEnvironmentAtoms } from "./threadCommands.ts";
import { createEnvironmentSessionAtoms } from "./session.ts";
import { runAtomCommand, squashAtomCommandFailure, type AtomCommand } from "./runtime.ts";
export type Server = ReturnType<typeof createServerEnvironmentAtoms>;
export type Library = ReturnType<typeof createLibraryCommands>;
export type Commands = Pick<
  Server,
  | "listSkillInventory"
  | "readSkillInventoryFile"
  | "listLibrarySkillSummaries"
  | "getProjectHarnessPins"
  | "setProjectHarnessPins"
  | "readThreadInstructions"
  | "readActivePromptSkill"
  | "writeActivePromptSkill"
  | "deleteActivePromptSkill"
  | "createActivePromptSkill"
  | "updateSettings"
> &
  Omit<Library, "authorMcpPackage"> &
  Pick<ReturnType<typeof createThreadEnvironmentAtoms>, "setActivePrompts">;

export type Authorization = {
  readonly socket: object;
  readonly route: object;
  readonly session: AuthSessionState;
  readonly config: ServerConfig;
};
export interface SkillsEnvironment {
  readonly config: ServerConfig | null;
  readonly authorization: Authorization | null;
  readonly waiting?: boolean;
}

export type CommandName = keyof Commands;
export type CommandInput<K extends CommandName> = Parameters<Commands[K]["run"]>[1]["input"];
export type CommandCheck = <K extends CommandName>(
  name: K,
  input?: CommandInput<K>,
  destination?: EnvironmentId,
) => boolean;

const capabilityFor: Record<CommandName, (config: ServerConfig) => boolean> = {
  listSkillInventory: (c) => c.environment.capabilities.skillInventory === true,
  readSkillInventoryFile: (c) => c.environment.capabilities.skillInventory === true,
  readActivePromptSkill: (c) =>
    c.environment.capabilities.activePromptsCatalog === true &&
    c.environment.capabilities.skillInventory !== true,
  writeActivePromptSkill: (c) => c.environment.capabilities.activePromptsManage === true,
  deleteActivePromptSkill: (c) => c.environment.capabilities.activePromptsManage === true,
  createActivePromptSkill: (c) => c.environment.capabilities.activePromptsManage === true,
  setActivePrompts: (c) => c.environment.capabilities.activePrompts === true,
  updateSettings: (c) => c.environment.capabilities.activePrompts === true,
  getProjectHarnessPins: (c) => c.environment.capabilities.projectDriverPromptPins === true,
  setProjectHarnessPins: (c) => c.environment.capabilities.projectDriverPromptPins === true,
  readThreadInstructions: (c) => c.environment.capabilities.threadInstructionsRead === true,
  listLibrarySkillSummaries: (c) => c.librarySkillSummaries === 1,
  list: (c) => c.libraryManagement === 1,
  readRevision: (c) => c.librarySkillSummaries === 1 || c.libraryManagement === 1,
  inspect: (c) => c.libraryManagement === 1,
  import: (c) => c.libraryManagement === 1,
  getSelection: (c) => c.libraryManagement === 1,
  previewSelection: (c) => c.libraryManagement === 1,
  commitSelection: (c) => c.libraryManagement === 1,
  previewExport: (c) => c.libraryPortable === 1,
  exportRevision: (c) => c.libraryPortable === 1,
  importRevision: (c) => c.libraryPortable === 1,
  previewTransfer: (c) => c.libraryPortable === 1,
  transfer: (c) => c.libraryPortable === 1,
  inspectSource: (c) => c.librarySources === 1,
  importSource: (c) => c.librarySources === 1,
  inspectCheckout: (c) => c.libraryCheckoutLock === 1,
  writeCheckoutLock: (c) => c.libraryCheckoutLock === 1,
};

function allowsCommand(
  name: CommandName,
  authority: Authorization | null,
  input: unknown,
  grantedByCommand: () => boolean,
) {
  if (
    !authority ||
    !authority.session.authenticated ||
    authority.session.teamHost ||
    !capabilityFor[name](authority.config)
  )
    return false;
  const { config, session } = authority;
  if (
    name === "inspectCheckout" &&
    input &&
    typeof input === "object" &&
    "threadId" in input &&
    input.threadId !== undefined &&
    config.libraryCheckoutThreadInspect !== 1
  )
    return false;
  if (name === "setActivePrompts" && !sessionGrantsScope(session, AuthOrchestrationOperateScope))
    return false;
  if (name === "updateSettings" && !sessionGrantsScope(session, AuthSettingsWriteScope))
    return false;
  if (
    (name === "writeActivePromptSkill" || name === "deleteActivePromptSkill") &&
    !sessionGrantsScope(session, AuthFilesystemReadScope)
  )
    return false;
  return grantedByCommand();
}

export function environmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  server: Pick<Server, "configValueAtom">,
) {
  const sessions = createEnvironmentSessionAtoms(runtime);
  const bootstraps = Atom.family((socket: RpcSession) => runtime.atom(socket.initialConfig));
  return Atom.family((id: EnvironmentId) =>
    Atom.make((get): SkillsEnvironment => {
      const config = get(server.configValueAtom(id));
      const transport = get(sessions.transportSessionAtom(id));
      const prepared = get(sessions.preparedConnectionAtom(id));
      const socket = Option.getOrNull(AsyncResult.getOrElse(transport, Option.none));
      const route = Option.getOrNull(AsyncResult.getOrElse(prepared, Option.none));
      if (!socket || !route)
        return { config, authorization: null, waiting: transport.waiting || prepared.waiting };
      const bootstrap = get(bootstraps(socket));
      const checked = get(sessions.socketSessionStateAtom(id));
      return {
        config,
        waiting: bootstrap.waiting || checked.waiting,
        authorization:
          bootstrap._tag === "Success" &&
          bootstrap.value.environment.environmentId === id &&
          checked._tag === "Success" &&
          checked.value.socket === socket &&
          "session" in checked.value
            ? { socket, route, config: bootstrap.value, session: checked.value.session }
            : null,
      };
    }),
  );
}

export function destinationCatalog<R, E>(runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>) {
  return runtime.atom(
    Stream.unwrap(
      Effect.map(EnvironmentRegistry, (registry) => SubscriptionRef.changes(registry.entries)),
    ),
  );
}

export function checkoutInput(launch: SkillsResolvedLaunch, registered = false) {
  const projectId = launch.project?.projectId;
  if (!projectId) return null;
  const threadId =
    !registered && launch.checkout === "worktree" ? launch.thread?.threadId : undefined;
  return { projectId, ...(threadId ? { threadId } : {}) };
}

const projectCommands = new Set<CommandName>([
  "getProjectHarnessPins",
  "setProjectHarnessPins",
  "getSelection",
  "previewSelection",
  "commitSelection",
  "inspectCheckout",
  "writeCheckoutLock",
]);
const libraryCommands = Object.keys(capabilityFor).filter(
  (name) =>
    ![
      "listSkillInventory",
      "readSkillInventoryFile",
      "readActivePromptSkill",
      "writeActivePromptSkill",
      "deleteActivePromptSkill",
      "createActivePromptSkill",
      "setActivePrompts",
      "updateSettings",
      "getProjectHarnessPins",
      "setProjectHarnessPins",
      "readThreadInstructions",
    ].includes(name),
) as CommandName[];

export function createSkillsAuthority(
  options: {
    registry: AtomRegistry.AtomRegistry;
    commands: Commands;
    environment: (id: EnvironmentId) => Atom.Atom<SkillsEnvironment>;
  },
  read: () => { id: EnvironmentId; launch: SkillsResolvedLaunch; visible: boolean },
  changed: () => void,
) {
  const { registry, environment, commands } = options;
  const mounts = new Map<EnvironmentId, () => void>();
  const value = (id = read().id) => registry.get(environment(id));
  const mount = (id: EnvironmentId) => {
    if (!mounts.has(id)) mounts.set(id, registry.subscribe(environment(id), changed));
  };
  const allows = (name: CommandName, payload?: unknown, destination?: EnvironmentId) => {
    const { id, launch, visible } = read();
    const target = destination ?? id;
    if (!visible || (!destination && !launch.inventoryTarget)) return false;
    if (projectCommands.has(name) && (!launch.project || target !== id)) return false;
    if (
      (name === "readThreadInstructions" || name === "setActivePrompts") &&
      (!launch.thread || target !== id)
    )
      return false;
    mount(target);
    const command = commands[name];
    return allowsCommand(
      name,
      value(target).authorization,
      payload,
      () => !("permissionAtom" in command) || registry.get(command.permissionAtom(target, payload)),
    );
  };
  const settings = () => value().config?.settings;
  const paused = () => settings()?.activePromptsEnabled === false;
  const locked = () => {
    const policy = value().config?.managedPolicy;
    return (
      isManagedSettingPath(policy, "defaultActivePromptSkills") ||
      (paused() && isManagedSettingPath(policy, "activePromptsEnabled"))
    );
  };
  return {
    value,
    mount,
    allows,
    settings,
    paused,
    locked,
    observe: (id: EnvironmentId, listener: (value: SkillsEnvironment) => void) =>
      registry.subscribe(environment(id), listener),
    clear() {
      for (const stop of mounts.values()) stop();
      mounts.clear();
    },
    packageAvailable: () => libraryCommands.some((name) => allows(name)),
    canUsePackageTools: (name: CommandName, input?: unknown, id?: EnvironmentId) =>
      libraryCommands.includes(name) && allows(name, input, id),
    permissions: () =>
      Object.fromEntries(
        (Object.keys(capabilityFor) as CommandName[]).map((name) => [
          name,
          allows(name, name === "inspectCheckout" ? checkoutInput(read().launch) : undefined),
        ]),
      ) as Record<CommandName, boolean>,
    async awaitDestination(name: CommandName, id: EnvironmentId, signal: AbortSignal) {
      mount(id);
      await Effect.runPromise(
        AtomRegistry.toStream(registry, environment(id)).pipe(
          Stream.filter((state) => !state.waiting),
          Stream.runHead,
          Effect.timeoutOption("6 seconds"),
        ),
        { signal },
      );
      return allows(name, undefined, id);
    },
    async call<K extends CommandName>(name: K, input: CommandInput<K>, signal: AbortSignal) {
      if (signal.aborted || !allows(name, input)) throw { reason: "denied" };
      const command = commands[name] as AtomCommand<
        { environmentId: EnvironmentId; input: CommandInput<K> },
        Effect.Success<ReturnType<Commands[K]["run"]>>,
        unknown
      >;
      const result = await runAtomCommand(
        registry,
        command,
        { environmentId: read().id, input },
        { signal, reportFailure: false },
      );
      if (result._tag !== "Success") throw squashAtomCommandFailure(result);
      return result.value;
    },
  };
}

export type SkillsAuthority = ReturnType<typeof createSkillsAuthority>;
