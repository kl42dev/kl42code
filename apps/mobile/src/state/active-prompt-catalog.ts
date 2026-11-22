import { createActivePromptCatalogAtomFamily } from "@t3tools/client-runtime/providerSkills";

import { serverEnvironment } from "./server";

export const activePromptCatalog = createActivePromptCatalogAtomFamily({
  listSkills: serverEnvironment.listActivePromptSkills,
});
