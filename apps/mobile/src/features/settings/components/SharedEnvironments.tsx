import { RegistryContext } from "@effect/atom-react";
import {
  sharedEnvironmentText,
  type SharedEnvironment,
} from "@t3tools/client-runtime/relay/team-host-sharing";
import { useGT, useMessages } from "gt-react-native";
import { useContext } from "react";

import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { teamHostSharing } from "../../../connection/personalHosts";
import {
  useWsConnectCursorList,
  useWsConnectRequest,
  WsConnectActions,
  WsConnectConfirmButton,
  WsConnectIssueMessage,
  WsConnectRow,
  WsConnectSection,
} from "./WsConnectSettingsParts";

/** Every environment that a team of this installation can reach, whoever owns it. */
export function SharedEnvironments() {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const list = useWsConnectCursorList<SharedEnvironment>();
  const action = useWsConnectRequest();
  const busy = list.busy || action.busy;
  const load = (more: boolean) =>
    list.load(
      (cursor) => teamHostSharing.list(registry, cursor),
      (page) => page.hosts,
      more,
    );

  async function disable(host: SharedEnvironment) {
    const result = await action.run(() => teamHostSharing.disable(registry, host));
    if (result.status === "ok") await load(false);
  }

  return (
    <WsConnectSection
      title={gt("Shared environments")}
      actions={
        <Button
          size="compact"
          label={list.items ? gt("Refresh shared environments") : gt("Show shared environments")}
          disabled={busy}
          onPress={() => void load(false)}
        />
      }
    >
      <WsConnectIssueMessage issue={list.issue ?? action.issue} />
      {list.items?.length === 0 ? (
        <Text className="text-sm text-foreground-muted">
          {gt("No environment is shared with a team.")}
        </Text>
      ) : null}
      {list.items?.map((host) => {
        const name = host.label ?? host.environmentId;
        return (
          <WsConnectRow key={host.enrollmentId}>
            <Text className="text-sm font-t3-semibold text-foreground">{name}</Text>
            <Text className="text-sm text-foreground-muted">{sharedEnvironmentText(host, m)}</Text>
            {host.status === "disabled" ? null : (
              <WsConnectActions>
                <WsConnectConfirmButton
                  label={gt("Disable")}
                  ariaLabel={gt("Disable sharing {environment}", { environment: name })}
                  title={gt("Disable sharing {environment}?", { environment: name })}
                  description={gt(
                    "Every team loses access within five minutes. The owner's own access stays.",
                  )}
                  disabled={busy}
                  onConfirm={() => void disable(host)}
                />
              </WsConnectActions>
            )}
          </WsConnectRow>
        );
      })}
      {list.cursor ? (
        <Button
          size="compact"
          label={gt("Load more")}
          disabled={busy}
          onPress={() => void load(true)}
        />
      ) : null}
    </WsConnectSection>
  );
}
