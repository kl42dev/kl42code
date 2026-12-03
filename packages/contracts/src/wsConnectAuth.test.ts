import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";

import {
  ConnectRegistryRevisionSummary,
  WsConnectClosedLibraryListResponse,
} from "./connectRegistry.ts";
import { WsConnectAuditPage } from "./wsConnectAudit.ts";
import {
  WsConnectCapabilities,
  WsConnectClosedAccountResponse,
  WsConnectListInvitationsResponse,
  WsConnectListTeamMembersResponse,
  WsConnectListUsersResponse,
  WsConnectSessionResponse,
  WsConnectSetDisplayNameRequest,
} from "./wsConnectAuth.ts";

const decodeDisplayName = Schema.decodeUnknownOption(WsConnectSetDisplayNameRequest);

it.each([
  ["zero-width space only", "\u200b", ""],
  ["soft hyphen only", "\u00ad", ""],
  ["word joiner only", "\u2060", ""],
  ["Hangul filler only", "\u3164", ""],
  ["Braille blank only", "\u2800", ""],
  ["blank mix of spaces, fillers and joiners", " \u00a0\u115f\uffa0\u2800\u200c\u200d ", ""],
  ["tag only", "\u{e0061}", ""],
  ["embedded tags", "Alice\u{e0061}\u{e0064}\u{e006d}\u{e0069}\u{e006e}", undefined],
  ["reserved tag code point", "Alice\u{e0000}", undefined],
  ["embedded BOM", "A\ufeffB", undefined],
  ["trailing BOM", "Alice\ufeff", undefined],
  ["embedded zero-width space", "A\u200bB", undefined],
  ["embedded soft hyphen", "A\u00adB", undefined],
  ["embedded word joiner", "A\u2060B", undefined],
  ["embedded Hangul filler", "한\u3164글", undefined],
  ["embedded Braille blank", "A\u2800B", undefined],
  ["bidirectional override", "A\u202eB", undefined],
  ["tab", "\t", undefined],
  ["lone surrogate", "\ud800", undefined],
  ["decomposed Latin", " Jose\u0301 ", "José"],
  ["composed Latin", "José", "José"],
  ["bound after NFC", "e\u0301".repeat(128), "é".repeat(128)],
  ["over bound after NFC", "e\u0301".repeat(129), undefined],
  ["64 astral characters", "😀".repeat(64), "😀".repeat(64)],
  ["65 astral characters", "😀".repeat(65), undefined],
  ["composed Hangul", "한글", "한글"],
  ["Devanagari with ZWJ", "क्\u200dष", "क्\u200dष"],
  ["Persian with ZWNJ", "علی\u200cرضا", "علی\u200cرضا"],
  ["emoji with ZWJ and a variation selector", "👩\u200d⚕\ufe0f", "👩\u200d⚕\ufe0f"],
  ["CJK", "李小龍", "李小龍"],
] as const)("validates display-name input: %s", (_label, input, expected) => {
  const result = Option.getOrUndefined(decodeDisplayName({ displayName: input }));
  expect(result?.displayName).toBe(expected);
});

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

it.each([
  {},
  { displayName: "Ada Lovelace" },
  { displayName: "Jose\u0301" },
  { displayName: "\u200b" },
])("decodes account references with optional display names (%j)", (name) => {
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
});

it("keeps the previous capabilities shape and accepts only a positive Vault flag", () => {
  const decode = Schema.decodeUnknownOption(WsConnectCapabilities, { onExcessProperty: "error" });
  const legacy = { teamsV1: true, auditV1: true };
  expect(Option.getOrUndefined(decode(legacy))).toEqual(legacy);
  expect(Option.getOrUndefined(decode({ ...legacy, vaultV1: true }))).toEqual({
    ...legacy,
    vaultV1: true,
  });
  expect(Option.isNone(decode({ ...legacy, vaultV1: false }))).toBe(true);
});
