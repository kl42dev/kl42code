import { createFileRoute, redirect } from "@tanstack/react-router";

import {
  legacyLibraryDestination,
  validateSkillsRouteSearch,
} from "../components/skills/skillsRouteSearch";

export const Route = createFileRoute("/_chat/settings/library")({
  validateSearch: validateSkillsRouteSearch,
  beforeLoad: ({ search, location }) => {
    throw redirect(legacyLibraryDestination(search, location.hash));
  },
});
