import { mFallback } from "gt-i18n";
import { expect, it } from "vite-plus/test";

import { wsConnectAuditActionText } from "./wsConnectSettingsLabels.ts";

it("falls back to technical text for historical server-session audit actions", () => {
  expect(wsConnectAuditActionText("host.assertion_issue", mFallback)).toBe("host.assertion_issue");
});
