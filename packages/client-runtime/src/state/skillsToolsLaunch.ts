import type { ConnectRegistryScope } from "@t3tools/contracts/connectRegistry";
import type { SkillsAuthority } from "./skillsAuthority.ts";
import type { SkillsView } from "./skillsManager.ts";
import type {
  SkillsConnectToolsLaunch,
  SkillsPackageTarget,
  SkillsUnavailable,
} from "./skillsManagerTypes.ts";
import type { SkillsSources } from "./skillsSources.ts";
import { connectSpaceLabel } from "./skillsSourceRows.ts";
import { reuseUnchanged } from "./serverConfigProjection.ts";

type NamedIntent = {
  readonly account: NonNullable<ReturnType<SkillsSources["connectAccount"]>> | null;
  readonly view: SkillsConnectToolsLaunch;
};
type Intent = "default" | NamedIntent | null;

export function createSkillsToolsLaunch({
  read,
  auth,
  sources,
  localReason,
  connectReason,
  open,
}: {
  read: () => SkillsView;
  auth: SkillsAuthority;
  sources: SkillsSources;
  localReason: () => SkillsUnavailable | null;
  connectReason: () => SkillsUnavailable | null;
  open: (target: SkillsPackageTarget) => void;
}) {
  const named = (scope: ConnectRegistryScope): NamedIntent => ({
    account: null,
    view: {
      kind: "pending",
      scope,
      reason: "connect-loading",
      spaceLabel: connectSpaceLabel(scope),
    },
  });
  const seed = (openDefault: boolean, scope?: ConnectRegistryScope): Intent =>
    scope ? named(scope) : openDefault ? "default" : null;
  const { context } = read();
  let intent = seed(context.packageTools === true, context.connectScope);

  const accountTools = {
    kind: "connect",
    scope: null,
    source: null,
    packageId: null,
    revisionId: null,
  } as const;
  function advance() {
    if (!intent || !read().visible) return;
    if (intent === "default") {
      const connect = read().tab === "connect";
      const reason = connect ? connectReason() : localReason();
      if (reason === "no-public-config" || (reason === "denied" && !auth.value().waiting))
        intent = null;
      if (!reason) open(connect ? accountTools : { kind: "local", ref: null });
      return;
    }

    if (intent.view.kind === "rejected") return;
    const { scope } = intent.view;
    const observed = sources.connectAccount();
    const account = observed === undefined ? intent.account : observed;
    const reason =
      intent.account && intent.account !== account
        ? account
          ? "stale"
          : "signed-out"
        : sources.connectLaunchReason(scope);
    const spaceLabel = reuseUnchanged(
      intent.view.spaceLabel,
      observed === undefined && reason === "connect-loading"
        ? intent.view.spaceLabel
        : observed && (!intent.account || intent.account === observed)
          ? sources.spaceLabel(scope)
          : connectSpaceLabel(scope),
    );
    if (reason === "connect-loading" || reason === "unavailable") {
      if (
        intent.view.reason !== reason ||
        intent.account !== account ||
        intent.view.spaceLabel !== spaceLabel
      )
        intent = { account, view: { kind: "pending", scope, reason, spaceLabel } };
    } else if (reason) {
      intent = { account, view: { kind: "rejected", scope, reason, spaceLabel } };
    } else {
      open({ ...accountTools, scope, source: sources.space(scope)?.ref ?? null });
      sources.setTeamScope(scope, true);
    }
  }

  return {
    advance,
    openConnect(scope?: ConnectRegistryScope) {
      if (!read().visible) return;
      if (scope) {
        intent = named(scope);
        advance();
      } else if (!connectReason()) open(accountTools);
    },
    reset(openDefault = false, scope?: ConnectRegistryScope) {
      intent = seed(openDefault, scope);
    },
    present: () => intent !== null && intent !== "default",
    snapshot: () => (intent && intent !== "default" ? intent.view : null),
  };
}
