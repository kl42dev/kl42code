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
      reason: "signed-out",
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

    const observed = sources.connectAccount();
    if (observed === undefined && connectReason() !== "no-public-config") return;
    if (
      intent.account &&
      (intent.account.accountId !== observed?.accountId || intent.account.epoch !== observed?.epoch)
    ) {
      intent = null;
      return;
    }

    const { scope } = intent.view;
    const reason = sources.connectLaunchReason(scope);
    if (reason === null) {
      intent = null;
      open({ ...accountTools, scope, source: sources.space(scope)?.ref ?? null });
      sources.setTeamScope(scope, true);
      return;
    }

    const account = observed ?? null;
    const spaceLabel = reuseUnchanged(
      intent.view.spaceLabel,
      account ? sources.spaceLabel(scope) : connectSpaceLabel(scope),
    );
    if (
      intent.view.reason === reason &&
      intent.account === account &&
      intent.view.spaceLabel === spaceLabel
    )
      return;
    intent = {
      account,
      view:
        reason === "signed-out" || reason === "checking" || reason === "unavailable"
          ? { kind: "pending", scope, reason, spaceLabel }
          : { kind: "rejected", scope, reason, spaceLabel },
    };
  }

  function snapshot() {
    if (!intent || intent === "default") return null;
    // Resume can publish before the live Connect observer has attached.
    if (intent.account && read().visible && sources.connectAccount() === undefined) return null;
    return intent.view;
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
    present: () => snapshot() !== null,
    snapshot,
  };
}
