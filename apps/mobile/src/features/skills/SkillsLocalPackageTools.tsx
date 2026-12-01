import type {
  SkillsDetail,
  SkillsManagerAdapter,
  SkillsManagerSnapshot,
} from "@t3tools/client-runtime/state/skillsManager";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { LibraryCheckoutPin } from "../settings/components/LibraryCheckoutPin";
import { LibraryMcpAuthor } from "../settings/components/LibraryMcpAuthor";
import { ProjectLibrary } from "../settings/components/ProjectLibrary";
import { SkillsActionButton, SkillsDisabledToolBoundary } from "./SkillsControlPrimitives";
import { unavailableReasonLabel } from "./skillsReasonLabels";

type PackageDetail = Extract<SkillsDetail, { readonly kind: "package" }>;

export function SkillsLocalPackageTools(props: {
  readonly adapter: SkillsManagerAdapter;
  readonly snapshot: SkillsManagerSnapshot;
  readonly detail?: PackageDetail | undefined;
}) {
  const { adapter, snapshot, detail } = props;
  const gt = useGT();
  const envId = snapshot.target.environmentId;
  const toolsCap = detail?.tools ?? snapshot.controls.openLocalTools;
  const hostEnabled = toolsCap.enabled;
  const connected = toolsCap.enabled || toolsCap.reason !== "unavailable";
  const target = detail?.target.kind === "local" ? detail.target : snapshot.toolsTarget;
  const targetRef = target?.kind === "local" ? target.ref : null;
  const project = snapshot.target.project;

  return (
    <View className="gap-3.5">
      <View className="gap-1">
        <Text accessibilityRole="header" className="text-base font-t3-semibold text-foreground">
          {gt("Local Package tools")}
        </Text>
        <Text selectable className="text-xs text-foreground-muted">
          {targetRef
            ? `${targetRef.packageId} · ${targetRef.revisionId}`
            : gt("Import, author, select, publish, and pin exact Library revisions.")}
        </Text>
      </View>
      {!toolsCap.enabled && toolsCap.reason !== "suspended" ? (
        <Text className="text-xs text-foreground-muted">
          {unavailableReasonLabel(toolsCap.reason, gt)}
        </Text>
      ) : null}
      {project ? (
        <>
          <SkillsActionButton
            capability={snapshot.controls.openRegisteredCheckout}
            label={gt("Registered checkout")}
            onPress={() => void adapter.openCheckout(true)}
          />
          <SkillsDisabledToolBoundary disabled={!hostEnabled}>
            <ProjectLibrary
              key={`library:${envId}:${project.projectId}`}
              environmentId={envId}
              projectId={project.projectId}
              connected={connected}
              enabled={hostEnabled}
            />
            <LibraryCheckoutPin
              key={`checkout:${envId}:${project.projectId}`}
              environmentId={envId}
              projectId={project.projectId}
              connected={connected}
              enabled={hostEnabled}
            />
          </SkillsDisabledToolBoundary>
        </>
      ) : (
        <>
          <Text className="text-xs text-foreground-muted">
            {gt("Select a project to manage saved Library selections and checkout locks.")}
          </Text>
          <SkillsDisabledToolBoundary disabled={!hostEnabled}>
            <LibraryMcpAuthor
              key={envId}
              environmentId={envId}
              connected={connected}
              enabled={hostEnabled}
              onAuthored={() => adapter.retry("local")}
            />
          </SkillsDisabledToolBoundary>
        </>
      )}
      <SkillsActionButton
        capability={snapshot.controls.closePackageTools}
        tone="text"
        label={gt("Close Package tools")}
        onPress={() => adapter.closePackageTools()}
      />
    </View>
  );
}
