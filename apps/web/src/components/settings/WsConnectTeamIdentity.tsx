import { wsConnectTeamIdText, type WsConnectTeamLabel } from "@t3tools/client-runtime/relay";

export function WsConnectTeamIdentity({ name, disambiguator }: WsConnectTeamLabel) {
  return (
    <>
      {name ? <bdi className="wrap-anywhere">{name}</bdi> : null}
      {disambiguator ? (
        <>
          {name ? " · " : null}
          <bdi
            dir="ltr"
            data-slot="team-id-badge"
            className="inline-block shrink-0 rounded bg-muted px-1 py-0.5 font-mono text-2xs font-normal text-muted-foreground"
          >
            {wsConnectTeamIdText(disambiguator)}
          </bdi>
        </>
      ) : null}
    </>
  );
}
