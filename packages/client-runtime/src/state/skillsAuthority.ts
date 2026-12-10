import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  activePromptSkillCreationRoots,
  activePromptSkillSlug,
  isManagedSettingPath,
  resolveProjectProviderInstanceEnabled,
  sessionGrantsScope,
  type AuthSessionState,
  type EnvironmentId,
  type ActivePromptSkillCreationRoots,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ServerConfig,
} from "@t3tools/contracts";
import { isWindowsAbsolutePath } from "@t3tools/shared/path";
import { joinPath } from "@t3tools/shared/fileLinks";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import type { RpcSession } from "../rpc/session.ts";
import type { SkillsResolvedLaunch } from "../skillsManager.ts";
import type { createLibraryCommands } from "./library.ts";
import type { createServerEnvironmentAtoms } from "./server.ts";
import type { createThreadEnvironmentAtoms } from "./threadCommands.ts";
import { createEnvironmentSessionAtoms } from "./session.ts";
import { followStreamInEnvironment } from "./environmentStreams.ts";
import { runAtomCommand, squashAtomCommandFailure, type AtomCommand } from "./runtime.ts";
import type { SkillsCreationPathPrecision } from "./skillsManagerTypes.ts";
export type Server = ReturnType<typeof createServerEnvironmentAtoms>;
export type Library = ReturnType<typeof createLibraryCommands>;
export type Commands = Pick<
  Server,
  | "previewSkillOperation"
  | "applySkillOperation"
  | "previewSkillUndo"
  | "applySkillUndo"
  | "listSkillOperations"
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
  readonly restricted?: boolean;
}
export type DestinationCatalog = ReturnType<typeof destinationCatalog>;
export interface CreatableSkillInstance {
  readonly instanceId: ProviderInstanceId;
  readonly label: string;
  readonly driver: ProviderDriverKind;
  readonly defaultLocation: "user" | "project";
  readonly roots: Omit<ActivePromptSkillCreationRoots, "project"> & {
    readonly project: string | null;
  };
  readonly locations: {
    readonly project: SkillCreationLocation | null;
    readonly user: SkillCreationLocation;
  };
}

type SkillCreationLocation = {
  readonly root: string;
  readonly pathPrecision: SkillsCreationPathPrecision;
};
const absolutePath = (root: string, windows: boolean) =>
  windows ? isWindowsAbsolutePath(root) && !/^[a-z]:$/i.test(root) : root.startsWith("/");
function joinSkillPath(root: string, segment: string, windows = /^[a-z]:|\\/i.test(root)) {
  if (windows && /^[a-z]:$/i.test(root)) return root + segment.replaceAll("/", "\\");
  return windows
    ? joinPath(root.replaceAll("/", "\\"), segment, "\\")
    : joinPath(root, segment, "/");
}

export function skillCreationPath(location: { readonly root: string | null } | null, name: string) {
  const slug = activePromptSkillSlug(name);
  return location?.root && slug ? joinSkillPath(location.root, `${slug}/SKILL.md`) : null;
}

export type CommandName = keyof Commands;
export type CommandInput<K extends CommandName> = Parameters<Commands[K]["run"]>[1]["input"];
export type CommandCheck = <K extends CommandName>(
  name: K,
  input?: CommandInput<K>,
  destination?: EnvironmentId,
) => boolean;

export function skillPlacementReady(
  { config, authorization, restricted }: SkillsEnvironment,
  id: EnvironmentId,
) {
  return (
    !restricted &&
    !authorization?.session.teamHost &&
    (config?.environment.environmentId === id ? config : authorization?.config)
      ?.skillPlacementOps === 1
  );
}
const placementCommands = new Set<CommandName>([
  "previewSkillOperation",
  "applySkillOperation",
  "previewSkillUndo",
  "applySkillUndo",
  "listSkillOperations",
]);
const placementCapability = (config: ServerConfig) => config.skillPlacementOps === 1;

const capabilityFor: Record<CommandName, (config: ServerConfig) => boolean> = {
  previewSkillOperation: placementCapability,
  applySkillOperation: placementCapability,
  previewSkillUndo: placementCapability,
  applySkillUndo: placementCapability,
  listSkillOperations: placementCapability,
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
  createdCopy = false,
  placementReady = false,
) {
  if (
    !authority ||
    !authority.session.authenticated ||
    authority.session.teamHost ||
    !(createdCopy && name === "readActivePromptSkill"
      ? authority.config.environment.capabilities.activePromptsCatalog === true
      : placementCommands.has(name)
        ? placementReady
        : capabilityFor[name](authority.config))
  )
    return false;
  const { config, session } = authority;
  if (
    placementCommands.has(name) &&
    (!sessionGrantsScope(session, AuthOrchestrationReadScope) ||
      !sessionGrantsScope(session, AuthFilesystemReadScope) ||
      ((name === "applySkillOperation" || name === "applySkillUndo") &&
        !sessionGrantsScope(session, AuthFilesystemWriteScope)))
  )
    return false;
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
  catalog = destinationCatalog(runtime),
) {
  const sessions = createEnvironmentSessionAtoms(runtime);
  const bootstraps = Atom.family((socket: RpcSession) => runtime.atom(socket.initialConfig));
  const links = Stream.unwrap(
    Effect.map(EnvironmentSupervisor, ({ session, prepared }) =>
      Stream.zipLatest(SubscriptionRef.changes(session), SubscriptionRef.changes(prepared)),
    ),
  );
  const connections = Atom.family((id: EnvironmentId) =>
    runtime.atom(followStreamInEnvironment(id, links)),
  );
  const none = { config: null, authorization: null };
  const grants = Atom.family((id: EnvironmentId) =>
    Atom.make((get): SkillsEnvironment => {
      const entries = get(catalog);
      if (entries._tag !== "Success") return { ...none, waiting: entries._tag === "Initial" };
      if (!entries.value.get(id)?.enabled) return none;
      const connection = get(connections(id));
      if (connection._tag !== "Success") return { ...none, waiting: connection._tag === "Initial" };
      const socket = Option.getOrNull(connection.value[0]);
      const route = Option.getOrNull(connection.value[1]);
      if (!socket || !route) return none;
      if (route.target._tag === "TeamHostConnectionTarget") return { ...none, restricted: true };
      const bootstrap = get(bootstraps(socket));
      const checked = get(sessions.socketSessionStateAtom(id));
      return {
        config: null,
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
  const configured = Atom.family((id: EnvironmentId) =>
    Atom.make((get) => ({ ...get(grants(id)), config: get(server.configValueAtom(id)) })),
  );
  return (id: EnvironmentId, withConfig = false) => (withConfig ? configured : grants)(id);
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
    !placementCommands.has(name as CommandName) &&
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
    environment: (id: EnvironmentId, withConfig?: boolean) => Atom.Atom<SkillsEnvironment>;
    destinations?: DestinationCatalog;
  },
  read: () => { id: EnvironmentId; launch: SkillsResolvedLaunch; visible: boolean },
  changed: () => void,
) {
  const { registry, environment, commands, destinations } = options;
  const mounts = new Map<EnvironmentId, () => void>();
  let stopCatalog: (() => void) | undefined;
  let creation:
    | {
        config: ServerConfig;
        project: SkillsResolvedLaunch["project"];
        cwd: string | null;
        instances: readonly CreatableSkillInstance[];
      }
    | undefined;
  const value = (id?: EnvironmentId) =>
    registry.get(environment(id ?? read().id, id === undefined));
  const disabled = (id: EnvironmentId) => {
    const catalog = destinations && registry.get(destinations);
    return catalog?._tag === "Success" && !catalog.value.get(id)?.enabled;
  };
  const mount = (id: EnvironmentId) => {
    if (!mounts.has(id))
      mounts.set(
        id,
        registry.subscribe(environment(id), () => {
          if (read().visible) changed();
        }),
      );
  };
  const allows = (
    name: CommandName,
    payload?: unknown,
    destination?: EnvironmentId,
    createdCopy = false,
  ) => {
    const { id, launch, visible } = read();
    const target = destination ?? id;
    if (
      !visible ||
      (!destination &&
        !launch.inventoryTarget &&
        !placementCommands.has(name) &&
        name !== "createActivePromptSkill" &&
        !(
          createdCopy &&
          name === "readActivePromptSkill" &&
          payload &&
          typeof payload === "object" &&
          "cwd" in payload &&
          payload.cwd === null
        )) ||
      disabled(target)
    )
      return false;
    if (placementCommands.has(name) && target !== id) return false;
    if (projectCommands.has(name) && (!launch.project || target !== id)) return false;
    if (
      (name === "readThreadInstructions" || name === "setActivePrompts") &&
      (!launch.thread || target !== id)
    )
      return false;
    const command = commands[name];
    const environment = placementCommands.has(name) ? value() : value(target);
    return allowsCommand(
      name,
      environment.restricted ? null : environment.authorization,
      payload,
      () => !("permissionAtom" in command) || registry.get(command.permissionAtom(target, payload)),
      createdCopy,
      skillPlacementReady(environment, target),
    );
  };
  async function call<K extends CommandName>(
    name: K,
    input: CommandInput<K>,
    signal: AbortSignal,
    createdCopy = false,
  ) {
    if (signal.aborted || !allows(name, input, undefined, createdCopy)) throw { reason: "denied" };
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
  }
  const settings = () => value().config?.settings;
  const ordinarySession = () => {
    if (!read().visible || disabled(read().id)) return null;
    const { authorization, restricted } = value(read().id);
    const session = authorization?.session;
    return !restricted && session?.authenticated && !session.teamHost ? authorization : null;
  };
  const paused = () => settings()?.activePromptsEnabled === false;
  const defaultPinsLocked = () =>
    isManagedSettingPath(value().config?.managedPolicy, "defaultActivePromptSkills");
  const locked = () => {
    const policy = value().config?.managedPolicy;
    return (
      defaultPinsLocked() || (paused() && isManagedSettingPath(policy, "activePromptsEnabled"))
    );
  };
  const environmentLabel = (id: EnvironmentId) => {
    const catalog = destinations && registry.get(destinations);
    return (
      (catalog?._tag === "Success" ? catalog.value.get(id)?.target.label : undefined) ??
      (id === read().id
        ? value().config?.environment.label
        : value(id).authorization?.config.environment.label) ??
      id
    );
  };
  return {
    value,
    environmentLabel: (id = read().id) => environmentLabel(id),
    pullDestinations() {
      if (!read().visible) return [];
      const catalog = destinations && registry.get(destinations);
      const ids =
        catalog?._tag === "Success"
          ? [...catalog.value].filter(([, entry]) => entry.enabled).map(([id]) => id)
          : [read().id];
      return ids.map(
        (environmentId) =>
          ({
            environmentId,
            label: environmentLabel(environmentId),
            reason: allows("importRevision", undefined, environmentId)
              ? null
              : value(environmentId).waiting
                ? "checking"
                : "denied",
          }) as const,
      );
    },
    pinDrivers(requested?: ProviderDriverKind) {
      const { project } = read().launch;
      if (!project || !read().visible) return [];
      const config = value().config;
      const stored =
        config?.settings.projectSettingsOverrides[project.projectId]?.activePromptSkillsByDriver;
      return [
        ...new Set([
          ...(config?.providers.map(({ driver }) => driver) ?? []),
          ...(Object.keys(stored ?? {}) as ProviderDriverKind[]),
          ...(requested ? [requested] : []),
        ]),
      ].sort();
    },
    creatableInstances(cwd: string | null): readonly CreatableSkillInstance[] {
      const project = cwd === null ? null : read().launch.project;
      const config = value().config;
      if (!config) return [];
      if (creation?.config === config && creation.project === project && creation.cwd === cwd)
        return creation.instances;
      const windows =
        config.environment.platform?.os === "windows" ||
        (cwd !== null && isWindowsAbsolutePath(cwd));
      const instances = config.providers.flatMap(
        ({ enabled, driver, instanceId, displayName, status }) => {
          const roots = activePromptSkillCreationRoots(driver);
          if (
            !enabled ||
            status === "disabled" ||
            !roots ||
            !resolveProjectProviderInstanceEnabled(
              config.settings,
              project?.projectId ?? null,
              instanceId,
            )
          )
            return [];
          const definition = config.settings.providerInstances[instanceId];
          const instance = definition?.config;
          const configuredHome =
            roots.claudeConfig &&
            instance &&
            typeof instance === "object" &&
            "homePath" in instance &&
            typeof instance.homePath === "string"
              ? instance.homePath.trim()
              : "";
          const variable =
            roots.claudeConfig &&
            definition?.environment?.findLast(
              ({ name }) => (windows ? name.toUpperCase() : name) === "CLAUDE_CONFIG_DIR",
            );
          const override =
            configuredHome ||
            (variable &&
            !variable.sensitive &&
            !variable.valueRedacted &&
            typeof variable.value === "string"
              ? variable.value.trim()
              : "");
          const home = windows ? "~\\" : "~/";
          const pathPrecision: SkillsCreationPathPrecision = override
            ? absolutePath(override, windows)
              ? "exact"
              : "server-relative"
            : windows
              ? "windows-home"
              : roots.claudeConfig
                ? "host-override"
                : "home-relative";
          return [
            {
              instanceId,
              driver,
              label: displayName ?? instanceId,
              defaultLocation: cwd === null ? ("user" as const) : ("project" as const),
              roots: { ...roots, project: cwd === null ? null : roots.project },
              locations: {
                project:
                  cwd === null
                    ? null
                    : {
                        root: joinSkillPath(cwd, roots.project, windows),
                        pathPrecision: absolutePath(cwd, windows)
                          ? ("exact" as const)
                          : ("server-relative" as const),
                      },
                user: {
                  root: override
                    ? joinSkillPath(override, "skills", windows)
                    : joinSkillPath(home, roots.user, windows),
                  pathPrecision,
                },
              },
            },
          ];
        },
      );
      creation = { config, project, cwd, instances };
      return instances;
    },
    watchDestinations() {
      if (!destinations) return;
      let ready = false;
      stopCatalog = registry.subscribe(
        destinations,
        (result) => {
          if (!read().visible || result._tag !== "Success") return;
          for (const [id, stop] of mounts)
            if (!result.value.get(id)?.enabled) {
              stop();
              mounts.delete(id);
            }
          for (const [id, entry] of result.value) if (entry.enabled) mount(id);
          if (ready) changed();
        },
        { immediate: true },
      );
      ready = true;
    },
    allows,
    createReason() {
      const { config, authorization } = value();
      const server = authorization?.config ?? config;
      if (server && !capabilityFor.createActivePromptSkill(server)) return "unsupported" as const;
      return allows("createActivePromptSkill") ? null : ("denied" as const);
    },
    checkoutPinReason(input: ReturnType<typeof checkoutInput>) {
      const { config, authorization } = value();
      const server = authorization?.config ?? config;
      if (
        server &&
        (server.libraryCheckoutLock !== 1 ||
          (input?.threadId && server.libraryCheckoutThreadInspect !== 1))
      )
        return "unsupported" as const;
      return input && allows("inspectCheckout", input) ? null : ("denied" as const);
    },
    settings,
    pinCountSettings() {
      const authority = ordinarySession();
      return authority?.config.environment.capabilities.activePrompts === true &&
        sessionGrantsScope(authority.session, AuthOrchestrationReadScope)
        ? settings()
        : undefined;
    },
    paused,
    locked,
    defaultPinsLocked,
    observe: (id: EnvironmentId, listener: (value: SkillsEnvironment) => void) =>
      registry.subscribe(environment(id), listener),
    clear() {
      creation = undefined;
      stopCatalog?.();
      stopCatalog = undefined;
      for (const stop of mounts.values()) stop();
      mounts.clear();
    },
    packageAvailable: () => libraryCommands.some((name) => allows(name)),
    canUsePackageTools: (name: CommandName, input?: unknown, id?: EnvironmentId) =>
      libraryCommands.includes(name) && allows(name, input, id),
    permissions: (enabled = true) =>
      Object.fromEntries(
        (Object.keys(capabilityFor) as CommandName[]).map((name) => [
          name,
          enabled &&
            allows(name, name === "inspectCheckout" ? checkoutInput(read().launch) : undefined),
        ]),
      ) as Record<CommandName, boolean>,
    async awaitDestination(name: CommandName, id: EnvironmentId, signal: AbortSignal) {
      if (!read().visible || signal.aborted || disabled(id)) return false;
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
    allowsCreatedCopyRead: (input: CommandInput<"readActivePromptSkill">) =>
      allows("readActivePromptSkill", input, undefined, true),
    fileReadAuthority(kind: "legacy" | "created", input: CommandInput<"readActivePromptSkill">) {
      const authority = ordinarySession();
      return authority && allows("readActivePromptSkill", input, undefined, kind === "created")
        ? authority
        : null;
    },
    allowsFileViewer() {
      const authority = ordinarySession();
      return authority !== null && sessionGrantsScope(authority.session, AuthFilesystemReadScope);
    },
    readCreatedCopy: (input: CommandInput<"readActivePromptSkill">, signal: AbortSignal) =>
      call("readActivePromptSkill", input, signal, true),
    call,
  };
}

export type SkillsAuthority = ReturnType<typeof createSkillsAuthority>;
