import { createFileRoute, redirect } from "@tanstack/react-router";

import { SkillsSettings } from "../components/settings/SkillsSettings";
import {
  skillsSearchAnchor,
  validateSkillsRouteSearch,
} from "../components/skills/skillsRouteSearch";

export const Route = createFileRoute("/_chat/settings/skills")({
  validateSearch: validateSkillsRouteSearch,
  beforeLoad: ({ search, location }) => {
    const target = skillsSearchAnchor(location.hash);
    if (target && search.tab === undefined) {
      throw redirect({
        to: "/settings/skills",
        search: { ...target, ...search },
        hash: location.hash,
        replace: true,
      });
    }
  },
  component: SkillsSettings,
});
