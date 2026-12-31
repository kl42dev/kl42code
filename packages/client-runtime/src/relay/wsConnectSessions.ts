import type { WsConnectActiveSession, WsConnectAdminUser } from "@t3tools/contracts/wsConnectAuth";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { wsConnectTime } from "./wsConnectReview.ts";
import type { WsConnectSettingsResult, WsConnectSettingsSession } from "./wsConnectSettings.ts";
import { formatWsConnectAccountLabel } from "./wsConnectSettingsLabels.ts";

export interface WsConnectSessionsProps {
  readonly settings: WsConnectSettingsSession;
  readonly accountId?: string | undefined;
  readonly signOut?: (() => Promise<void>) | undefined;
  readonly user?: WsConnectAdminUser;
}

export type WsConnectSessionList = readonly WsConnectActiveSession[] | null;

export function wsConnectSessionsView(
  { settings, signOut, user }: WsConnectSessionsProps,
  sessions: WsConnectSessionList,
  setSessions: (sessions: WsConnectSessionList) => void,
  run: <A>(
    operation: () => Promise<WsConnectSettingsResult<A>>,
  ) => Promise<WsConnectSettingsResult<A>>,
  m: MFunctionType,
) {
  const username = user && formatWsConnectAccountLabel(user);
  const scope = m(
    msg(
      "This ends Connect access. Devices stay signed in to personal machines. Access to shared environments ends within five minutes.",
    ),
  );

  async function load() {
    const result = await run(
      user ? () => settings.listUserSessions(user.userId) : settings.listSessions,
    );
    if (result.status === "ok") setSessions(result.value.sessions);
  }

  async function revoke(session: WsConnectActiveSession) {
    if (session.current) return signOut?.();
    const result = await run(() => settings.revokeSession(session.sessionId, user?.userId));
    if (result.status === "ok" && sessions)
      setSessions(sessions.filter((row) => row.sessionId !== session.sessionId));
  }

  async function revokeAll() {
    const result = await run(
      user ? () => settings.signOutUser(user.userId) : settings.signOutEverywhere,
    );
    if (result.status === "ok") setSessions([]);
  }

  return {
    title: [m(msg("Sessions")), username].filter(Boolean).join(" · "),
    collapsed: !!user && !sessions,
    loadLabel: sessions ? m(msg("Refresh sessions")) : m(msg("Show sessions")),
    load: () => void load(),
    close: user ? () => setSessions(null) : undefined,
    emptyMessage: sessions?.length === 0 ? m(msg("No active sessions.")) : null,
    confirmAll:
      !user || sessions?.length
        ? {
            label: m(msg("Sign out everywhere")),
            title: username
              ? m(msg("Sign {username} out everywhere?"), { username })
              : m(msg("Sign out on all devices?")),
            description: user
              ? scope
              : scope + " " + m(msg("This also removes the saved sign-in from this device.")),
            onConfirm: () => void revokeAll(),
          }
        : null,
    row(session: WsConnectActiveSession) {
      const label =
        session.deviceLabel ??
        (session.createdAt
          ? m(msg("Device not reported"))
          : m(msg("Signed in before device details were recorded")));
      const device = session.current ? `${label} · ${m(msg("This device"))}` : label;
      const expiry = m(msg("Expires {time}"), { time: wsConnectTime(session.expiresAt) });
      const action = m(msg("Sign out"));
      return {
        device,
        expiry,
        signedIn: session.createdAt
          ? m(msg("Signed in {time}"), { time: wsConnectTime(session.createdAt) })
          : null,
        confirm:
          user || signOut
            ? {
                label: action,
                ariaLabel: [action, device, expiry].join(" · "),
                title: m(msg("Sign out of this session?")),
                description: [username, device, expiry].filter(Boolean).join(" · ") + ". " + scope,
                onConfirm: () => void revoke(session),
              }
            : null,
      };
    },
  };
}
