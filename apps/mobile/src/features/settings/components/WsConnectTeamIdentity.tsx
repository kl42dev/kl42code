import {
  isolateBidiText,
  wsConnectTeamIdText,
  type WsConnectTeamLabel,
} from "@t3tools/client-runtime/relay";

import { AppText as Text } from "../../../components/ui/AppText";

export function WsConnectTeamIdentity({ name, disambiguator }: WsConnectTeamLabel) {
  return (
    <>
      {isolateBidiText(name)}
      {disambiguator ? (
        <>
          {name ? " · " : null}
          <Text>{wsConnectTeamIdText(disambiguator)}</Text>
        </>
      ) : null}
    </>
  );
}
