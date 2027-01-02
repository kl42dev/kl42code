import { environmentAccessLabel } from "@t3tools/client-runtime/relay/connect-environments";
import { sharedWithText } from "@t3tools/client-runtime/relay/team-host-sharing";
import { EnvironmentId } from "@t3tools/contracts";
import { getTranslationsSnapshot, initializeGT } from "gt-react";
import { expect, it } from "vite-plus/test";

import { DEFAULT_LOCALE } from "./locales";
import { m, setActiveLocale } from "./messages";
import german from "./translations/de.json";

it("finds the translation of shared texts that have a $context and values", async () => {
  initializeGT({
    defaultLocale: DEFAULT_LOCALE,
    locales: [DEFAULT_LOCALE, "de"],
    loadTranslations: async () => german,
  });
  await getTranslationsSnapshot("de");
  setActiveLocale("de");
  try {
    expect(
      sharedWithText(
        [
          {
            environmentId: EnvironmentId.make("studio"),
            state: "active",
            teamId: "design",
            teamName: "Design",
            administered: true,
            enrollmentId: "enrollment",
            approvalId: null,
          },
        ],
        m,
      ),
    ).toBe("Geteilt mit Design");
    expect(environmentAccessLabel(["Design", "Web"], m)).toBe("Geteilt von Design, Web");
  } finally {
    setActiveLocale(DEFAULT_LOCALE);
  }
});
