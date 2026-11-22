import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import type { LibrarySourceNotice } from "@t3tools/contracts/librarySource";
import {
  createLibrarySourceWorkflow,
  supportsLibrarySources,
} from "@t3tools/client-runtime/state/librarySourceWorkflow";
import { useGT } from "gt-react-native";
import { Fragment, useContext, useState, useSyncExternalStore } from "react";
import { View } from "react-native";
import { library } from "../../../state/library";
import { serverEnvironment } from "../../../state/server";
import { AppText as Text, AppTextInput } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { ThemedSwitch } from "../../../components/ui/ThemedSwitch";

const HARNESS_LABELS = { codex: "Codex", claudeAgent: "Claude", omp: "OMP" } as const;

export function LibraryGithubSource(props: {
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
  readonly onImported: () => void;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const allowed = useAtomValue(library.importSource.permissionAtom(props.environmentId));
  const [workflow] = useState(() =>
    createLibrarySourceWorkflow({
      commands: library,
      registry,
      environmentId: props.environmentId,
      available: () =>
        supportsLibrarySources(
          registry.get(serverEnvironment.configValueAtom(props.environmentId)),
        ),
      onImported: () => props.onImported(),
    }),
  );
  const state = useSyncExternalStore(workflow.subscribe, workflow.getSnapshot);
  const [url, setUrl] = useState("");
  const [claudeDistribution, setClaudeDistribution] = useState(false);
  if (!supportsLibrarySources(config)) return null;
  const disabled = !allowed || !props.connected || state.busy;
  const noticeLabel = (code: LibrarySourceNotice["code"]) => {
    switch (code) {
      case "generated-manifest":
        return gt(
          "No t3-package.json: T3 generated one from the layout. It is part of the revision.",
        );
      case "rerooted":
        return gt("Placed under skills/ so harnesses can discover it. File bytes are unchanged.");
      case "claude-distribution":
        return gt("Author's Claude Code distribution: intended for Claude, not Codex or OMP.");
      case "agents-unsupported":
        return gt("Agents are kept but not supported by any harness projection yet.");
      case "hooks-unsupported":
        return gt("Hooks are kept but not supported by any harness projection yet.");
      case "automations-unsupported":
        return gt("Automations are kept but unsupported.");
      case "native-config-unsupported":
        return gt("Commands, rules, MCP and other native configuration are kept as files only.");
      case "nested-skills":
        return gt("SKILL.md files outside skills/NAME/ are kept as files only.");
      case "skills-skipped":
        return gt("Skill folders without a portable name are kept as files only.");
      case "executable-content":
        return gt("Executable or script files. Nothing is run during import.");
      case "gitlinks-skipped":
        return gt("Submodules are not downloaded.");
    }
  };
  const warningLabel = (warning: string) =>
    warning === "omp-description-compression"
      ? gt(
          "Description over 100 characters: OMP may shorten it with an extra background model request when the skill loads.",
        )
      : warning;
  const error = (() => {
    switch (state.error) {
      case null:
        return null;
      case "url-invalid":
        return gt(
          "Use a public https://github.com/OWNER/REPO/tree/REF/FOLDER URL without credentials, query or fragment.",
        );
      case "ref-not-found":
        return gt("Repository or ref not found. Only public repositories are supported.");
      case "ref-ambiguous":
        return gt("This URL matches more than one branch or tag. Use a commit URL instead.");
      case "path-not-found":
        return gt("Folder not found at that ref.");
      case "layout-mismatch":
        return gt(
          "No .claude-plugin/plugin.json in this folder, so it is not a Claude distribution.",
        );
      case "source-limit":
        return gt("Source exceeds the Library import limits (2047 files, about 7.5 MB).");
      case "source-unreachable":
        return gt("GitHub could not be reached from this environment.");
      case "rate-limited":
        return gt("GitHub rate limit reached. Try again later.");
      case "source-changed":
        return gt("Source changed. Inspect it again before importing.");
      case "source-invalid":
        return gt(
          "Source rejected: symlinks, credential-like files, unexpected content or no recognizable package.",
        );
      case "access-denied":
        return gt("This connection lacks permission for that Library operation.");
      default:
        return gt("Library request failed. Refresh and try again.");
    }
  })();
  const review = state.review;
  return (
    <View className="gap-3 border-t border-border-subtle pt-3">
      <Text className="text-sm font-t3-semibold text-foreground">{gt("Import from GitHub")}</Text>
      <Text selectable className="text-xs text-foreground-muted">
        {gt(
          "Public github.com tree URL with a branch, tag or commit and an optional folder. This environment downloads only that folder at its exact commit and runs nothing. Requires settings.write.",
        )}
      </Text>
      {!allowed && props.connected ? (
        <Text selectable className="text-xs text-foreground-muted">
          {gt("This connection cannot import GitHub sources (settings.write required).")}
        </Text>
      ) : null}
      <AppTextInput
        accessibilityLabel={gt("GitHub tree URL")}
        value={url}
        onChangeText={(value) => {
          setUrl(value);
          workflow.discard();
        }}
        editable={!state.busy && props.connected}
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType="url"
        className="min-h-11 rounded-xl bg-card px-3 text-base text-foreground"
      />
      <View className="flex-row items-center justify-between gap-3">
        <Text className="flex-1 text-xs text-foreground-muted">
          {gt("Author's Claude Code distribution")}
        </Text>
        <ThemedSwitch
          accessibilityLabel={gt("Author's Claude Code distribution")}
          disabled={state.busy}
          value={claudeDistribution}
          onValueChange={(value) => {
            setClaudeDistribution(value);
            workflow.discard();
          }}
        />
      </View>
      <Button
        tone="secondary"
        disabled={disabled || !url.trim()}
        onPress={() =>
          void workflow.inspect(url.trim(), claudeDistribution ? "claude-distribution" : "package")
        }
        label={gt("Inspect GitHub source")}
      />
      {error ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
      {review ? (
        <View className="gap-3 border-t border-border-subtle pt-3">
          <Text selectable className="text-xs text-foreground-muted">
            {gt("Confirm exact revision import")}
          </Text>
          <Text selectable className="text-xs text-foreground-muted">
            {review.source.owner}/{review.source.repo} · {review.source.ref} →{" "}
            {review.source.commit} · /{review.source.path}
          </Text>
          <Text selectable className="text-xs text-foreground-muted">
            {review.summary.packageId} · {review.summary.version ?? ""} ·{" "}
            {review.manifest === "declared" ? gt("Declared manifest") : gt("Generated manifest")}
          </Text>
          <Text selectable className="text-xs text-foreground-muted">
            {review.summary.revisionId}
          </Text>
          <Text selectable className="text-xs text-foreground-muted">
            {gt("Files")}: {review.summary.fileCount} · {review.summary.totalBytes} B
          </Text>
          <Text selectable className="text-xs text-foreground-muted">
            {gt("Excluded entries")}: {review.excluded.join(", ") || "∅"}
          </Text>
          {review.alreadyImported ? (
            <Text selectable className="text-xs text-foreground-muted">
              {gt(
                "This revision is already imported. Confirm again to check and repair its files.",
              )}
            </Text>
          ) : null}
          {review.sameVersionRevisions.length > 0 ? (
            <Text selectable className="text-xs text-foreground-muted">
              {gt(
                "This version label already has different revisions. Existing revisions are retained.",
              )}
            </Text>
          ) : null}
          {review.notices.map((notice) => (
            <Text selectable className="text-xs text-foreground-muted" key={notice.code}>
              {noticeLabel(notice.code)} ({notice.count}): {notice.paths.join(", ")}
              {notice.count > notice.paths.length ? ", …" : ""}
            </Text>
          ))}
          <Text selectable className="text-xs text-foreground-muted">
            {review.files
              .map(
                (file) =>
                  `${file.path} · ${file.size} B · ${file.executable ? "x" : "-"} · ${file.sha256}`,
              )
              .join("\n")}
          </Text>
          {review.components.map((component) => (
            <Text selectable className="text-xs text-foreground-muted" key={component.id}>
              {component.kind} · {component.id} · {component.closure.join(", ")} ·{" "}
              {component.digest}
            </Text>
          ))}
          <Text className="text-sm font-t3-semibold text-foreground">
            {gt("Compatibility if the whole package is selected")}
          </Text>
          {review.compatibility.map((entry) => {
            const unsupported = entry.components.filter((c) => c.status === "unsupported");
            return (
              <Fragment key={entry.harness}>
                <Text selectable className="text-xs text-foreground-muted">
                  {HARNESS_LABELS[entry.harness]} ·{" "}
                  {entry.failure ??
                    gt("{projected} projected, {unsupported} unsupported", {
                      projected: entry.components.filter((c) => c.status === "projected").length,
                      unsupported: unsupported.length,
                    })}
                  {unsupported.length > 0
                    ? ` · ${unsupported.map((c) => `${c.componentId}: ${c.problem ?? ""}`).join(", ")}`
                    : ""}
                </Text>
                {entry.components.flatMap((component) =>
                  component.warnings.map((warning) => (
                    <Text
                      selectable
                      className="text-xs text-foreground-muted"
                      key={`${component.componentId}:${warning}`}
                    >
                      {HARNESS_LABELS[entry.harness]} · {component.componentId} ·{" "}
                      {warningLabel(warning)}
                    </Text>
                  )),
                )}
              </Fragment>
            );
          })}
          <Button
            tone="secondary"
            disabled={disabled}
            onPress={() => void workflow.confirm()}
            label={gt("Import reviewed revision")}
          />
          <Button
            tone="secondary"
            disabled={state.busy}
            onPress={workflow.discard}
            label={gt("Cancel import")}
          />
        </View>
      ) : null}
      {state.imported ? (
        <Text selectable className="text-xs text-foreground-muted">
          {gt("Imported revision")} · {state.imported.summary.packageId} ·{" "}
          {state.imported.summary.revisionId}
        </Text>
      ) : null}
    </View>
  );
}
