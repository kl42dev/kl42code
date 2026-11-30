import type {
  SkillsDetail,
  SkillsManagerAdapter,
  SkillsManagerSnapshot,
} from "@t3tools/client-runtime/state/skillsManager";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useEnvironments } from "../../state/environments";
import { LibraryCheckoutPin } from "../settings/components/LibraryCheckoutPin";
import { LibraryMcpAuthor } from "../settings/components/LibraryMcpAuthor";
import { ProjectLibrary } from "../settings/components/ProjectLibrary";

type PackageDetail = Extract<SkillsDetail, { readonly kind: "package" }>;

export function SkillsLocalPackageTools(props: {
  readonly adapter: SkillsManagerAdapter;
  readonly snapshot: SkillsManagerSnapshot;
  readonly detail?: PackageDetail | undefined;
}) {
  const { adapter, snapshot, detail } = props;
  const gt = useGT();
  const { environments } = useEnvironments();
  const envId = snapshot.context.environmentId;
  const connected =
    environments.find((e) => e.environmentId === envId)?.connection.phase === "connected";
  const targetRef = detail?.target.kind === "local" ? detail.target.ref : null;
  const project = snapshot.launch.project;
  const canInspectRegistered = adapter.canUsePackageTools("inspectCheckout");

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
      {project ? (
        <>
          <Button
            size="compact"
            tone="secondary"
            disabled={snapshot.busy || !canInspectRegistered}
            accessibilityHint={
              !canInspectRegistered
                ? gt("Inspecting the registered checkout lock is unavailable here.")
                : undefined
            }
            label={gt("Registered checkout")}
            onPress={() => void adapter.openCheckout(true)}
          />
          <ProjectLibrary
            key={`library:${envId}:${project.projectId}`}
            environmentId={envId}
            projectId={project.projectId}
            connected={connected}
          />
          <LibraryCheckoutPin
            key={`checkout:${envId}:${project.projectId}`}
            environmentId={envId}
            projectId={project.projectId}
            connected={connected}
          />
        </>
      ) : (
        <>
          <Text className="text-xs text-foreground-muted">
            {gt("Select a project to manage saved Library selections and checkout locks.")}
          </Text>
          <LibraryMcpAuthor
            key={envId}
            environmentId={envId}
            connected={connected}
            onAuthored={() => adapter.retry("local")}
          />
        </>
      )}
      <Button
        size="compact"
        tone="text"
        label={gt("Close Package tools")}
        onPress={() => adapter.closePackageTools()}
      />
    </View>
  );
}
