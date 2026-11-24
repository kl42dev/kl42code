import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";

import {
  ConnectRegistryRevisionSummary,
  WsConnectClosedLibraryListResponse,
} from "./connectRegistry.ts";
import { WsConnectAuditPage } from "./wsConnectAudit.ts";
import {
  WsConnectClosedAccountResponse,
  WsConnectListInvitationsResponse,
  WsConnectListTeamMembersResponse,
  WsConnectListUsersResponse,
  WsConnectSessionResponse,
} from "./wsConnectAuth.ts";

const identity = {
  userId: "00000000-0000-4000-8000-000000000001",
  username: "account",
};
const timestamp = "2026-11-24T00:00:00.000Z";
const decodeReferences = Schema.decodeUnknownSync(
  Schema.Struct({
    session: WsConnectSessionResponse,
    users: WsConnectListUsersResponse,
    roster: WsConnectListTeamMembersResponse,
    invitations: WsConnectListInvitationsResponse,
    closed: WsConnectClosedAccountResponse,
    libraries: WsConnectClosedLibraryListResponse,
    revision: ConnectRegistryRevisionSummary,
    audit: WsConnectAuditPage,
  }),
);

it.each([{}, { displayName: "Ada Lovelace" }])(
  "decodes account references with optional display names (%j)",
  (name) => {
    const account = { ...identity, ...name };
    const member = { ...account, enabled: true, role: "member" };
    const invitation = {
      ...account,
      invitationId: "00000000-0000-4000-8000-000000000002",
      purpose: "activate",
      expiresAt: timestamp,
      redeemedAt: null,
      ticketExpiresAt: null,
    };
    const session = { account: { ...account, role: "member" }, expiresAt: timestamp };
    const users = { users: [member] };
    const roster = { members: [member] };
    const invitations = { pendingUsers: [account], invitations: [invitation] };
    const closed = { account: { ...account, closedAt: timestamp, libraryDisposition: "kept" } };
    const libraries = {
      libraries: [{ ...account, closedAt: timestamp, disposition: "kept" }],
      nextCursor: null,
    };
    const revision = {
      packageId: "demo",
      revisionId: `sha256:${"a".repeat(64)}`,
      version: null,
      name: null,
      fileCount: 1,
      totalBytes: 10,
      publishedAt: timestamp,
      publisher: account,
      sourceEnvironmentId: null,
    };
    const audit = {
      events: [
        {
          id: "00000000-0000-4000-8000-000000000003",
          actorId: account.userId,
          actorName: account.username,
          ...(name.displayName && {
            actorDisplayName: name.displayName,
            targetDisplayName: name.displayName,
          }),
          action: "account.rename",
          teamId: null,
          targetType: "account",
          targetId: account.userId,
          occurredAt: timestamp,
          details: { after: { username: account.username } },
        },
      ],
      nextCursor: null,
    };
    const references = { session, users, roster, invitations, closed, libraries, revision, audit };
    expect(decodeReferences(references)).toEqual(references);
  },
);
