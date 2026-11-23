import {
  WsConnectAuditTimestamp,
  type WsConnectAuditAdminQuery,
} from "@t3tools/contracts/wsConnectAudit";
import type {
  WsConnectClosedLibraryDeletePreview,
  WsConnectClosedLibraryTransferPreview,
} from "@t3tools/contracts/connectRegistry";
import type { LibraryPortableFile } from "@t3tools/contracts/libraryPortable";
import { decodeFilePreviewText } from "@t3tools/shared/filePreview";
import { Base64 } from "effect/encoding";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

const isTimestamp = Schema.is(WsConnectAuditTimestamp);
let dateTimeFormat: Intl.DateTimeFormat | undefined;

export function wsConnectTime(value: string) {
  dateTimeFormat ??= new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
  return dateTimeFormat.format(Date.parse(value));
}

export function wsConnectLibraryLinkCount(
  placements:
    | WsConnectClosedLibraryDeletePreview["placementsToUnlink"]
    | WsConnectClosedLibraryTransferPreview["placementsToUnlink"],
) {
  return typeof placements === "number" ? placements : placements.length;
}

function wsConnectAuditDate(value: string) {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const localTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/u.exec(trimmed);
  const utc = /^\d{4}-\d{2}-\d{2}$/u.test(trimmed)
    ? `${trimmed}T00:00:00Z`
    : localTime
      ? `${trimmed}${localTime[1] === undefined ? ":00" : ""}Z`
      : trimmed;
  return isTimestamp(utc) ? utc : null;
}

export function wsConnectAuditFilters({
  from,
  to,
  action,
  actorId,
  targetType,
  targetId,
}: Record<
  "from" | "to" | "action" | "actorId" | "targetType" | "targetId",
  string
>): WsConnectAuditAdminQuery | null {
  const after = wsConnectAuditDate(from);
  const before = wsConnectAuditDate(to);
  if (after === null || before === null) return null;
  return {
    ...(after && { from: after }),
    ...(before && { to: before }),
    ...(action.trim() && { action: action.trim() }),
    ...(actorId.trim() && { actorId: actorId.trim() }),
    ...(targetType.trim() && { targetType: targetType.trim() }),
    ...(targetId.trim() && { targetId: targetId.trim() }),
  };
}

export function wsConnectLibraryFilePreview(file: LibraryPortableFile) {
  const limit = 64 * 1024;
  const bytes = Base64.decode(file.contentBase64.slice(0, Math.ceil((limit + 1) / 3) * 4));
  if (Result.isFailure(bytes)) return null;
  try {
    return decodeFilePreviewText(bytes.success.subarray(0, limit), bytes.success.length > limit);
  } catch {
    return null;
  }
}
