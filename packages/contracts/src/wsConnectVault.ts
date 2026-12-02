import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const WS_CONNECT_VAULT_PREFIX = "/v1/ws-connect/vault";
const spacesPath = `${WS_CONNECT_VAULT_PREFIX}/spaces` as const;
const spacePath = `${spacesPath}/:spaceId` as const;
const itemsPath = `${spacePath}/items` as const;
const itemPath = `${itemsPath}/:itemId` as const;

export const WS_CONNECT_VAULT_PATHS = {
  status: `${WS_CONNECT_VAULT_PREFIX}/status`,
  spaces: spacesPath,
  items: itemsPath,
  item: itemPath,
  createItem: `${WS_CONNECT_VAULT_PREFIX}/items`,
  purgeItem: `${itemPath}/purge`,
  revealField: `${itemPath}/reveal`,
  spaceAudit: `${spacePath}/audit`,
  adminAudit: `${WS_CONNECT_VAULT_PREFIX}/admin/audit`,
} as const;

export const WS_CONNECT_VAULT_LIMITS = {
  bodyBytes: 256 * 1024,
  metadataBytes: 8192,
  valueArrayBytes: 131_072,
  cursorLength: 256,
  pageSize: 50,
  fields: 16,
  version: 2_147_483_647,
  fieldOrdinal: Number.MAX_SAFE_INTEGER,
} as const;

const limits = WS_CONNECT_VAULT_LIMITS;
const utf8 = new TextEncoder();
const jsonBytes = (data: unknown) => utf8.encode(JSON.stringify(data)).byteLength;

function boundedText(minimum: number, maximum: number) {
  return Schema.String.check(
    Schema.makeFilter((value) => {
      if (/[\uD800-\uDFFF]/u.test(value)) return false;
      const length = utf8.encode(value).byteLength;
      return length >= minimum && length <= maximum;
    }),
  );
}

export const WsConnectVaultId = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u),
);
const newItemId = WsConnectVaultId.check(Schema.isUUID(4));
export const WsConnectVaultVersion = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(1),
  Schema.isLessThanOrEqualTo(limits.version),
);
export const WsConnectVaultItemKind = Schema.Literals([
  "password",
  "api_key",
  "token",
  "note",
  "mcp_credential",
]);
export const WsConnectVaultFieldType = Schema.Literals(["password", "token", "text"]);
export const WsConnectVaultFieldId = Schema.String.check(
  Schema.isPattern(/^f_[1-9][0-9]{0,15}$/u),
  Schema.makeFilter((id) => Number(id.slice(2)) <= limits.fieldOrdinal),
);
export const WsConnectVaultSpaceSelector = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("private") }),
  Schema.Struct({ kind: Schema.Literal("team"), teamId: WsConnectVaultId }),
]);

const timestampPattern = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.\d{6}Z$/u;
export const WsConnectVaultTimestamp = Schema.String.check(
  Schema.makeFilter((value) => {
    const match = timestampPattern.exec(value);
    if (!match) return false;
    const [, year, month, day, hour, minute, second] = match.map(Number);
    const leapYear = year! % 4 === 0 && (year! % 100 !== 0 || year! % 400 === 0);
    const monthDays = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    return (
      year! >= 1 &&
      day! >= 1 &&
      day! <= (monthDays[month! - 1] ?? 0) &&
      hour! <= 23 &&
      minute! <= 59 &&
      second! <= 59
    );
  }),
);

const eventId = Schema.String.check(
  Schema.isPattern(/^[1-9][0-9]{0,18}$/u),
  Schema.makeFilter((value) => value.length < 19 || value <= "9223372036854775807"),
);
const opaqueCursor = Schema.String.check(
  Schema.isMaxLength(limits.cursorLength),
  Schema.isPattern(/^[A-Za-z0-9_-]+$/u),
);
const page = {
  limit: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(limits.pageSize)),
  ),
  cursor: Schema.optionalKey(opaqueCursor),
};

export const WsConnectVaultSpaceCursor = Schema.Tuple([
  WsConnectVaultId,
  Schema.NullOr(WsConnectVaultId),
]);
export const WsConnectVaultItemsCursor = Schema.Tuple([
  WsConnectVaultId,
  WsConnectVaultId,
  Schema.Boolean,
  WsConnectVaultTimestamp,
  WsConnectVaultId,
]);
export const WsConnectVaultAuditCursor = Schema.Union([
  Schema.Tuple([Schema.Literals(["private", "team"]), WsConnectVaultId, WsConnectVaultId, eventId]),
  Schema.Tuple([Schema.Literal("installation"), WsConnectVaultId, Schema.Null, eventId]),
]);

const encodeBase64Url = Schema.encodeSync(Schema.StringFromBase64Url);
const decodeBase64Url = Schema.decodeUnknownOption(Schema.StringFromBase64Url);
const isOpaqueCursor = Schema.is(opaqueCursor);

export function encodeVaultCursor(coordinates: ReadonlyArray<string | boolean | null>) {
  return encodeBase64Url(JSON.stringify(coordinates));
}

export function decodeVaultCursor<S extends Schema.Decoder<unknown>>(schema: S, cursor: string) {
  if (!isOpaqueCursor(cursor)) return undefined;
  const text = Option.getOrUndefined(decodeBase64Url(cursor));
  if (text === undefined || encodeBase64Url(text) !== cursor) return undefined;
  try {
    const coordinates: unknown = JSON.parse(text);
    if (JSON.stringify(coordinates) !== text) return undefined;
    return Option.getOrUndefined(Schema.decodeUnknownOption(schema)(coordinates));
  } catch {
    return undefined;
  }
}

export const WsConnectVaultStatus = Schema.Struct({
  mode: Schema.Literal("exception"),
  admitted: Schema.Boolean,
});
export const WsConnectVaultSpaceQuery = Schema.Struct(page);
export const WsConnectVaultItemsQuery = Schema.Struct({
  ...page,
  archived: Schema.optionalKey(Schema.Boolean),
});
export const WsConnectVaultAuditQuery = Schema.Struct(page);

const spaceId = Schema.NullOr(WsConnectVaultId);
const space = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("private"), spaceId }),
  Schema.Struct({ kind: Schema.Literal("team"), spaceId, teamId: WsConnectVaultId }),
]);
export const WsConnectVaultSpacePage = Schema.Struct({
  spaces: Schema.Array(space).check(Schema.isMaxLength(limits.pageSize)),
  nextCursor: Schema.optionalKey(opaqueCursor),
});

const title = boundedText(1, 128);
const tags = Schema.Array(boundedText(0, 32)).check(Schema.isMaxLength(16));
const label = boundedText(1, 64);
const value = boundedText(0, 4096);
const newField = { label, type: WsConnectVaultFieldType, value };
const fieldMetadata = Schema.Struct({
  id: WsConnectVaultFieldId,
  label,
  type: WsConnectVaultFieldType,
});
const fieldBounds = [Schema.isMinLength(1), Schema.isMaxLength(limits.fields)] as const;

export const WsConnectVaultItem = Schema.Struct({
  itemId: WsConnectVaultId,
  kind: WsConnectVaultItemKind,
  version: WsConnectVaultVersion,
  title,
  tags,
  fields: Schema.Array(fieldMetadata).check(...fieldBounds),
  archivedAt: Schema.NullOr(WsConnectVaultTimestamp),
  updatedAt: WsConnectVaultTimestamp,
});
export const WsConnectVaultItemPage = Schema.Struct({
  items: Schema.Array(WsConnectVaultItem).check(Schema.isMaxLength(limits.pageSize)),
  nextCursor: Schema.optionalKey(opaqueCursor),
});

export function fitsVaultEnvelope(
  metadata: Pick<WsConnectVaultItem, "title" | "tags" | "fields">,
  values: ReadonlyArray<{ readonly id: string; readonly value: string }>,
) {
  return jsonBytes(metadata) <= limits.metadataBytes && jsonBytes(values) <= limits.valueArrayBytes;
}

export const WsConnectVaultCreateItem = Schema.Struct({
  space: WsConnectVaultSpaceSelector,
  itemId: newItemId,
  kind: WsConnectVaultItemKind,
  title,
  tags: Schema.optionalKey(tags),
  fields: Schema.Array(Schema.Struct(newField)).check(...fieldBounds),
}).check(
  Schema.makeFilter((input) =>
    fitsVaultEnvelope(
      {
        title: input.title,
        tags: input.tags ?? [],
        fields: input.fields.map(({ label, type }, index) => ({
          id: `f_${index + 1}`,
          label,
          type,
        })),
      },
      input.fields.map(({ value }, index) => ({ id: `f_${index + 1}`, value })),
    ),
  ),
);

const editField = Schema.Union([
  Schema.Struct({ op: Schema.Literal("keep"), id: WsConnectVaultFieldId, label }),
  Schema.Struct({ op: Schema.Literal("replace"), id: WsConnectVaultFieldId, label, value }),
  Schema.Struct({ op: Schema.Literal("new"), ...newField }),
]);
export const WsConnectVaultEditItem = Schema.Struct({
  expectedVersion: WsConnectVaultVersion,
  title,
  tags,
  fields: Schema.Array(editField).check(...fieldBounds),
}).check(
  Schema.makeFilter((input) => {
    // Existing field types, kept values and the next ordinal are known only after the row lock.
    let minimumOrdinal =
      1n +
      input.fields.reduce((highest, field) => {
        if (field.op === "new") return highest;
        const ordinal = BigInt(field.id.slice(2));
        return ordinal > highest ? ordinal : highest;
      }, 0n);
    const values: Array<{ id: string; value: string }> = [];
    const fields = input.fields.map((field) => {
      const id = field.op === "new" ? `f_${minimumOrdinal++}` : field.id;
      values.push({ id, value: field.op === "keep" ? "" : field.value });
      return { id, label: field.label, type: field.op === "new" ? field.type : ("text" as const) };
    });
    return fitsVaultEnvelope({ title: input.title, tags: input.tags, fields }, values);
  }),
);

const expectedVersion = { expectedVersion: WsConnectVaultVersion };
export const WsConnectVaultSetArchive = Schema.Struct({
  ...expectedVersion,
  action: Schema.Literals(["archive", "restore"]),
});
export const WsConnectVaultPurgeItem = Schema.Struct(expectedVersion);
export const WsConnectVaultRevealField = Schema.Struct({
  ...expectedVersion,
  fieldId: WsConnectVaultFieldId,
});
export const WsConnectVaultRevealedField = Schema.Struct({
  itemId: WsConnectVaultId,
  version: WsConnectVaultVersion,
  fieldId: WsConnectVaultFieldId,
  value,
});

export const WsConnectVaultAuditAction = Schema.Literals([
  "create",
  "edit",
  "archive",
  "restore",
  "delete",
  "reveal",
  "admit_account",
  "recover_account",
  "recovery_fence",
  "recovery_reconcile",
  "recovery_exit",
  "key_activate",
  "key_retire",
  "authority_enable",
  "authority_disable",
  "team_recover",
]);
const auditEvent = {
  id: eventId,
  time: WsConnectVaultTimestamp,
  action: WsConnectVaultAuditAction,
  actorUserId: Schema.optionalKey(WsConnectVaultId),
  operatorLabel: Schema.optionalKey(boundedText(1, 64)),
};
export const WsConnectVaultAuditEvent = Schema.Union([
  Schema.Struct({ ...auditEvent, itemId: WsConnectVaultId, version: WsConnectVaultVersion }),
  Schema.Struct({ ...auditEvent, subjectUserId: Schema.optionalKey(WsConnectVaultId) }),
]);
export const WsConnectVaultAuditPage = Schema.Struct({
  events: Schema.Array(WsConnectVaultAuditEvent).check(Schema.isMaxLength(limits.pageSize)),
  nextCursor: Schema.optionalKey(opaqueCursor),
});

export const WS_CONNECT_VAULT_ERROR_STATUSES = {
  invalid_input: 400,
  invalid_session: 401,
  vault_not_admitted: 403,
  forbidden: 403,
  not_found: 404,
  version_conflict: 409,
  item_exists: 409,
  invalid_state: 409,
  request_too_large: 413,
  rate_limited: 429,
  internal_error: 500,
  vault_unavailable: 503,
} as const;
export type WsConnectVaultErrorCode = keyof typeof WS_CONNECT_VAULT_ERROR_STATUSES;
export const WsConnectVaultError = Schema.Struct({
  code: Schema.Literals(Object.keys(WS_CONNECT_VAULT_ERROR_STATUSES) as WsConnectVaultErrorCode[]),
});

export type WsConnectVaultItem = typeof WsConnectVaultItem.Type;
export type WsConnectVaultCreateItem = typeof WsConnectVaultCreateItem.Type;
export type WsConnectVaultEditItem = typeof WsConnectVaultEditItem.Type;
export type WsConnectVaultSetArchive = typeof WsConnectVaultSetArchive.Type;
export type WsConnectVaultPurgeItem = typeof WsConnectVaultPurgeItem.Type;
export type WsConnectVaultRevealField = typeof WsConnectVaultRevealField.Type;
export type WsConnectVaultRevealedField = typeof WsConnectVaultRevealedField.Type;
export type WsConnectVaultSpaceSelector = typeof WsConnectVaultSpaceSelector.Type;
export type WsConnectVaultSpacePage = typeof WsConnectVaultSpacePage.Type;
export type WsConnectVaultItemPage = typeof WsConnectVaultItemPage.Type;
export type WsConnectVaultAuditPage = typeof WsConnectVaultAuditPage.Type;
export type WsConnectVaultAuditCursor = typeof WsConnectVaultAuditCursor.Type;
export type WsConnectVaultItemsCursor = typeof WsConnectVaultItemsCursor.Type;
export type WsConnectVaultSpaceCursor = typeof WsConnectVaultSpaceCursor.Type;
export type WsConnectVaultError = typeof WsConnectVaultError.Type;
