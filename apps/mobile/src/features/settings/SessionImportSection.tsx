import { useAtomValue } from "@effect/atom-react";
import { buildProjectCreateCommand } from "@t3tools/client-runtime/operations/projects";
import { findProjectByPath } from "@t3tools/client-runtime/state/projects";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { CommandId, ProjectId, type AgentSessionProjectCandidate } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { T, useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { View } from "react-native";
import { uuidv4 } from "../../lib/uuid";
import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { agentSessionImport, agentSessionScan } from "../../state/agentSessions";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentProjects, projectEnvironment } from "../../state/projects";
import { useEnvironmentScope } from "../../state/session";
import { HostOperateScope } from "@t3tools/client-runtime/state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";
import { importSessionCandidate } from "./sessionImport";

const SOURCE_LABELS = {
  omp: "OMP",
  pi: "Pi",
  piDurable: "Pi Durable",
  codex: "Codex",
  claudeAgent: "Claude",
};

export function SessionImportSection() {
  const gt = useGT();
  const { selectedTargets } = useSettingsEnvironmentFilter();
  const [open, setOpen] = useState(false);
  return (
    <SettingsSection title={gt("Existing sessions")}>
      <ListActionRow
        icon="arrow.down.circle"
        label={open ? gt("Close session import") : gt("Import existing sessions")}
        onPress={() => setOpen(!open)}
      />
      {open
        ? selectedTargets.map((environment) => (
            <EnvironmentImport key={environment.environmentId} environment={environment} />
          ))
        : null}
    </SettingsSection>
  );
}

function EnvironmentImport({ environment }: { readonly environment: SettingsTarget }) {
  const gt = useGT();
  const environmentId = environment.environmentId;
  const canOperate = useEnvironmentScope(environmentId, HostOperateScope);
  const scanPermission = useAtomValue(agentSessionScan.permissionAtom(environmentId));
  const importPermission = useAtomValue(agentSessionImport.permissionAtom(environmentId));
  const scan = useAtomCommand(agentSessionScan, { reportFailure: false });
  const create = useAtomCommand(projectEnvironment.create, { reportFailure: false });
  const importThreads = useAtomCommand(agentSessionImport, { reportFailure: false });
  const [candidates, setCandidates] = useState<readonly AgentSessionProjectCandidate[] | null>(
    null,
  );
  const [busy, setBusy] = useState(canOperate && scanPermission);
  const pending = useRef(false);
  const [message, setMessage] = useState<string | null>(null);
  const [visibleCount, setVisibleCount] = useState(25);

  async function run(action: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setMessage(null);
    try {
      await action();
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : gt("Could not import sessions. Try again."),
      );
    }
    pending.current = false;
    setBusy(false);
  }

  function scanSessions() {
    void run(async () => {
      setCandidates(null);
      const result = await scan({ environmentId, input: {} });
      if (AsyncResult.isFailure(result)) throw squashAtomCommandFailure(result);
      setCandidates(result.value.candidates);
      if (result.value.truncated)
        setMessage(gt("The scan reached its limit. Some sessions may be missing."));
    });
  }

  const scanOnOpen = useEffectEvent(() => {
    pending.current = true;
    void scan({ environmentId, input: {} }).then((result) => {
      pending.current = false;
      setBusy(false);
      if (AsyncResult.isFailure(result)) {
        const error = squashAtomCommandFailure(result);
        setMessage(error instanceof Error ? error.message : gt("Could not scan sessions."));
      } else {
        setCandidates(result.value.candidates);
        if (result.value.truncated)
          setMessage(gt("The scan reached its limit. Some sessions may be missing."));
      }
    });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opening import or gaining permission requests a fresh server filesystem scan
  useEffect(() => {
    if (canOperate && scanPermission) scanOnOpen();
  }, [canOperate, scanPermission]);

  function importCandidate(candidate: AgentSessionProjectCandidate) {
    void run(async () => {
      const result = await importSessionCandidate(candidate, {
        findProject: (path) =>
          findProjectByPath(
            appAtomRegistry
              .get(environmentProjects.projectsAtom)
              .filter((project) => project.environmentId === environmentId),
            path,
          )?.id,
        createProject: async (candidate) => {
          const projectId = ProjectId.make(uuidv4());
          const result = await create({
            environmentId,
            input: {
              ...buildProjectCreateCommand({
                commandId: CommandId.make(uuidv4()),
                projectId,
                workspaceRoot: candidate.path,
              }),
              createWorkspaceRootIfMissing: false,
            },
          });
          if (AsyncResult.isFailure(result)) throw squashAtomCommandFailure(result);
          // Keep the server-created ID even while its projection is still in flight.
          setCandidates(
            (current) =>
              current?.map((entry) =>
                entry.path === candidate.path ? { ...entry, projectId } : entry,
              ) ?? null,
          );
          return projectId;
        },
        importThreads: async (projectId, expectedWorkspaceRoot) => {
          const result = await importThreads({
            environmentId,
            input: { projectId, expectedWorkspaceRoot },
          });
          if (AsyncResult.isFailure(result)) throw squashAtomCommandFailure(result);
          return result.value;
        },
      });
      setMessage(
        gt(
          "Imported {imported} threads; {skipped} skipped. Already imported history is not duplicated.",
          { imported: result.importedCount, skipped: result.skippedCount },
        ),
      );
    });
  }

  return (
    <View className="gap-2 p-4">
      <Text className="text-base text-foreground">{environment.label}</Text>
      <Text className="text-sm text-foreground-muted">
        <T>
          Scan Claude, Codex, Pi and OMP history on this machine. Existing projects can be imported
          again.
        </T>
      </Text>
      {!canOperate ? (
        <Text className="text-sm text-foreground-muted">
          <T>This connection cannot import projects or thread history.</T>
        </Text>
      ) : null}
      <ListActionRow
        icon="arrow.clockwise"
        label={gt("Scan existing sessions")}
        disabled={busy || !scanPermission || !canOperate}
        loading={busy}
        onPress={scanSessions}
      />
      {message ? (
        <Text selectable accessibilityLiveRegion="polite" className="text-sm text-foreground-muted">
          {message}
        </Text>
      ) : null}
      {candidates?.length === 0 ? (
        <Text className="text-sm text-foreground-muted">
          <T>No sessions found.</T>
        </Text>
      ) : null}
      {candidates?.slice(0, visibleCount).map((candidate) => (
        <View key={candidate.path} className="gap-1">
          <Text className="text-base text-foreground">{candidate.title}</Text>
          <Text className="text-sm text-foreground-muted">{candidate.path}</Text>
          <Text className="text-sm text-foreground-muted">
            {gt("{sources} · {count} threads", {
              sources: candidate.sources.map((source) => SOURCE_LABELS[source]).join(", "),
              count: candidate.threadCount,
            })}
          </Text>
          <ListActionRow
            icon="arrow.down.circle"
            label={candidate.alreadyImported ? gt("Import new history") : gt("Import history")}
            disabled={busy || !canOperate || !importPermission}
            onPress={() => importCandidate(candidate)}
          />
        </View>
      ))}
      {candidates && candidates.length > visibleCount ? (
        <ListActionRow
          icon="chevron.down"
          label={gt("Show more projects")}
          onPress={() => setVisibleCount((count) => count + 25)}
        />
      ) : null}
    </View>
  );
}
