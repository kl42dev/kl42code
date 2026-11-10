import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type {
  ProjectSetupAdvice,
  ProjectSetupInventory,
  ProjectSetupPreview,
} from "@t3tools/contracts";
import { useRef, useState } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { projectSetup } from "../../../state/projectSetup";
import { useAtomCommand } from "../../../state/use-atom-command";
import { SettingsSwitchRow } from "./SettingsSwitchRow";

export function ProjectSetupAssistant({
  project,
  environmentLabel,
}: {
  readonly project: EnvironmentProject;
  readonly environmentLabel: string;
}) {
  const inspect = useAtomCommand(projectSetup.inspect, { reportFailure: false });
  const preview = useAtomCommand(projectSetup.preview, { reportFailure: false });
  const apply = useAtomCommand(projectSetup.apply, { reportFailure: false });
  const advise = useAtomCommand(projectSetup.advise, { reportFailure: false });
  const canInspect = useAtomValue(projectSetup.inspect.permissionAtom(project.environmentId));
  const canPreview = useAtomValue(projectSetup.preview.permissionAtom(project.environmentId));
  const canApply = useAtomValue(projectSetup.apply.permissionAtom(project.environmentId));
  const canAdvise = useAtomValue(projectSetup.advise.permissionAtom(project.environmentId));
  const [inventory, setInventory] = useState<ProjectSetupInventory | null>(null);
  const [proposal, setProposal] = useState<ProjectSetupPreview | null>(null);
  const [advice, setAdvice] = useState<typeof ProjectSetupAdvice.Type | null>(null);
  const [command, setCommand] = useState("");
  const [localWorktrees, setLocalWorktrees] = useState(false);
  const [envFiles, setEnvFiles] = useState<readonly string[]>([]);
  const [activate, setActivate] = useState(false);
  const [replaceId, setReplaceId] = useState<string | undefined>();
  const [generatorId, setGeneratorId] =
    useState<ProjectSetupInventory["aiGenerators"][number]["id"]>();
  const [model, setModel] = useState("");
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const target = { environmentId: project.environmentId };

  const run = async <A, E>(
    work: () => Promise<AtomCommandResult<A, E>>,
    success: (value: A) => void,
  ) => {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    setSaved(null);
    await work()
      .then((result) => {
        if (result._tag === "Success") success(result.value);
        else if (!isAtomCommandInterrupted(result)) {
          const failure = squashAtomCommandFailure(result);
          setError(
            failure instanceof Error
              ? failure.message
              : "The request failed. Try inspecting the checkout again.",
          );
        }
      })
      .catch((cause: unknown) => {
        setError(cause instanceof Error ? cause.message : "The request failed. Try again.");
      });
    pendingRef.current = false;
    setPending(false);
  };
  const inspectCheckout = () =>
    void run(
      () => inspect({ ...target, input: { projectId: project.id } }),
      (value) => {
        setInventory(value);
        setProposal(null);
        setAdvice(null);
        setCommand(value.suggestedCommand ?? "");
        setEnvFiles([]);
        setActivate(false);
        setReplaceId(undefined);
        setGeneratorId(undefined);
      },
    );
  const invalidate = () => {
    setProposal(null);
    setSaved(null);
  };

  return (
    <View className="gap-3 p-4">
      <Text className="text-base font-semibold text-foreground">{environmentLabel}</Text>
      <Text className="text-sm text-foreground-muted" selectable>
        {project.workspaceRoot}
      </Text>
      <Button
        label={inventory ? "Inspect checkout again" : "Suggest setup"}
        onPress={inspectCheckout}
        disabled={!canInspect || pending}
        loading={pending}
      />
      {error ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
      {saved ? (
        <Text accessibilityRole="alert" className="text-sm text-foreground">
          {saved}
        </Text>
      ) : null}
      {inventory ? (
        <>
          <Text className="text-sm text-foreground-muted">
            Setup files are shared by this checkout and its worktrees. Saving does not run commands.
          </Text>
          {inventory.manifests.map((manifest) => (
            <Text key={manifest.path} selectable className="text-sm text-foreground">
              {manifest.path}: {manifest.summary}
            </Text>
          ))}
          {inventory.lockfiles.length ? (
            <Text selectable className="text-sm text-foreground-muted">
              Lockfiles: {inventory.lockfiles.join(", ")}
            </Text>
          ) : null}
          {inventory.warnings.map((warning) => (
            <Text key={warning} className="text-sm text-foreground-muted">
              {warning}
            </Text>
          ))}
          <SettingsSwitchRow
            label="Create worktrees in .wt inside this project"
            value={localWorktrees}
            disabled={pending}
            onValueChange={(value) => {
              setLocalWorktrees(value);
              invalidate();
            }}
          />
          <Text className="text-base font-t3-medium text-foreground">Setup command</Text>
          <AppTextInput
            accessibilityLabel="Setup command"
            value={command}
            editable={!pending}
            multiline
            onChangeText={(value) => {
              setCommand(value);
              invalidate();
            }}
            className="min-h-20 rounded-xl bg-card p-3 text-base text-foreground"
          />
          <Text className="text-sm text-foreground-muted">
            Select only environment files that every worktree should share. None are selected by
            default; selected files are required.
          </Text>
          {inventory.envCandidates.map(({ path }) => (
            <SettingsSwitchRow
              key={path}
              label={path}
              value={envFiles.includes(path)}
              disabled={pending}
              onValueChange={(selected) => {
                setEnvFiles((files) =>
                  selected ? [...files, path] : files.filter((file) => file !== path),
                );
                invalidate();
              }}
            />
          ))}
          <SettingsSwitchRow
            label="Activate for this project"
            subtitle="Use the existing Actions runner when a new worktree is created."
            value={activate}
            disabled={pending}
            onValueChange={(value) => {
              setActivate(value);
              setReplaceId(undefined);
              invalidate();
            }}
          />
          {activate ? (
            <>
              <Text className="text-sm text-foreground-muted">
                Keep existing actions and add setup, or explicitly select a setup action to replace.
              </Text>
              {inventory.actionsBefore
                .filter((action) => action.runOnWorktreeCreate)
                .map((action) => (
                  <SettingsSwitchRow
                    key={action.id}
                    label={`Replace ${action.name}`}
                    subtitle={action.command}
                    value={replaceId === action.id}
                    disabled={pending}
                    onValueChange={(selected) => {
                      setReplaceId(selected ? action.id : undefined);
                      invalidate();
                    }}
                  />
                ))}
            </>
          ) : null}
          <Text className="text-sm text-foreground-muted">
            Current Actions source: {inventory.actionsSource}
          </Text>
          {inventory.aiGenerators.length ? (
            <>
              <Text className="text-base font-t3-medium text-foreground">Optional AI advice</Text>
              <Text className="text-sm text-foreground-muted">
                The displayed manifest summaries, lockfile names and environment paths are sent to
                the selected provider. No environment contents or tools are included. This uses your
                provider allowance or API billing. Only providers that support proposals without
                tools are listed. Review suggestions before changing the command.
              </Text>
              {inventory.aiGenerators.map((generator) => (
                <SettingsSwitchRow
                  key={generator.id}
                  label={generator.name}
                  value={generatorId === generator.id}
                  disabled={pending}
                  onValueChange={(selected) => {
                    setGeneratorId(selected ? generator.id : undefined);
                    setAdvice(null);
                  }}
                />
              ))}
              <AppTextInput
                accessibilityLabel="AI model"
                placeholder="Model ID"
                value={model}
                editable={!pending}
                onChangeText={(value) => {
                  setModel(value);
                  setAdvice(null);
                }}
                className="min-h-11 rounded-xl bg-card p-3 text-base text-foreground"
              />
              <Button
                label="Get AI advice"
                disabled={pending || !canAdvise || !generatorId || !model.trim()}
                onPress={() => {
                  if (!generatorId) return;
                  void run(
                    () =>
                      advise({
                        ...target,
                        input: {
                          projectId: project.id,
                          inventoryRevision: inventory.inventoryRevision,
                          generatorId,
                          model: model.trim(),
                        },
                      }),
                    setAdvice,
                  );
                }}
              />
              {advice ? (
                <SetupText label="AI suggestions" text={JSON.stringify(advice, null, 2)} />
              ) : null}
            </>
          ) : null}
          <Button
            label="Preview changes"
            disabled={pending || !canPreview || !command.trim()}
            onPress={() =>
              void run(
                () =>
                  preview({
                    ...target,
                    input: {
                      projectId: project.id,
                      inventoryRevision: inventory.inventoryRevision,
                      command: command.trim(),
                      ...(localWorktrees ? { worktreesDirectory: ".wt" } : {}),
                      envFiles: envFiles.map((path) => ({ path, required: true })),
                      activation: activate ? "activateForProject" : "repositoryOnly",
                      ...(replaceId ? { replaceSetupActionId: replaceId } : {}),
                    },
                  }),
                setProposal,
              )
            }
          />
          {proposal ? (
            <>
              {proposal.warnings.map((warning) => (
                <Text key={warning} className="text-sm text-foreground-muted">
                  {warning}
                </Text>
              ))}
              {proposal.files.map((file) => (
                <View key={file.path} className="gap-2">
                  <Text className="text-base font-t3-medium text-foreground">{file.path}</Text>
                  <SetupText label="Before" text={file.before ?? "File does not exist."} />
                  <SetupText label="Changes" text={file.diff} />
                </View>
              ))}
              <SetupText
                label="Actions before"
                text={JSON.stringify(proposal.actionsBefore, null, 2)}
              />
              <SetupText
                label="Actions after"
                text={JSON.stringify(proposal.actionsAfter, null, 2)}
              />
              <Button
                label={
                  proposal.activation === "activateForProject"
                    ? "Save files and activate Actions"
                    : "Save files"
                }
                disabled={pending || !canApply}
                onPress={() =>
                  void run(
                    () =>
                      apply({
                        ...target,
                        input: { projectId: project.id, previewRevision: proposal.previewRevision },
                      }),
                    (value) => {
                      setProposal(null);
                      setInventory(null);
                      setSaved(
                        `Saved ${value.filesSaved.join(", ")}.${value.actionActivated ? " Project Actions activated." : ""}${value.warnings.length ? `\n${value.warnings.join("\n")}` : ""}`,
                      );
                    },
                  )
                }
              />
              <Button
                label="Discard preview"
                tone="text"
                disabled={pending}
                onPress={() => setProposal(null)}
              />
            </>
          ) : null}
          <Button
            label="Close setup"
            tone="text"
            disabled={pending}
            onPress={() => {
              setInventory(null);
              setProposal(null);
              setAdvice(null);
            }}
          />
        </>
      ) : null}
    </View>
  );
}

function SetupText({ label, text }: { readonly label: string; readonly text: string }) {
  return (
    <View className="gap-1">
      <Text className="text-sm font-t3-medium text-foreground">{label}</Text>
      <Text selectable className="rounded-xl bg-card p-3 font-mono text-xs text-foreground">
        {text}
      </Text>
    </View>
  );
}
