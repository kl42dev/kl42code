import { Link } from "@tanstack/react-router";
import { T3_PROJECT_FILE_NAME } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { formatProviderDriverKindLabel } from "../../providerModels";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SkillsAction, useSkillsFeedback } from "./SkillsFeedback";
import type { SkillsViewProps } from "./useSkillsManager";

export function SkillsControls({ adapter, snapshot }: SkillsViewProps) {
  const gt = useGT();
  const feedback = useSkillsFeedback();
  const { controls, paused, pins, target, tab, pinEditors, toolsTarget } = snapshot;
  const editor = pinEditors.find(({ scope }) => scope === tab);
  const harnesses = pinEditors.filter(({ scope }) => scope === "driver");
  return (
    <>
      {editor &&
      (paused ||
        pins.unavailable ||
        pins.configured.length > 0 ||
        pins.automatic?.length ||
        pins.fromCheckout) ? (
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
          {paused ? (
            <>
              <Badge size="sm" variant="warning">
                {gt("Paused")}
              </Badge>
              <span>{gt("Configured pins stay saved while Active prompts is off.")}</span>
              <Button
                render={
                  <Link
                    to="/settings/labs"
                    hash="active-prompts-beta"
                    search={{
                      project: undefined,
                      checkout: undefined,
                      machine: target.environmentId,
                    }}
                  />
                }
                size="xs"
                variant="ghost"
              >
                {gt("Open Labs")}
              </Button>
            </>
          ) : (
            <>
              {pins.unavailable ? (
                <Badge size="sm" variant="warning">
                  {gt("Unavailable")}
                </Badge>
              ) : null}
              {!pins.unavailable || pins.effective.length > 0 ? (
                <Badge size="sm" variant="secondary">
                  {gt("{count} on", { count: pins.effective.length })}
                </Badge>
              ) : null}
            </>
          )}
          <span className="min-w-0 wrap-anywhere">
            {pins.fromCheckout ? <>{T3_PROJECT_FILE_NAME} · </> : null}
            {pins.configured.join(", ")}
          </span>
          {pins.automatic?.length ? (
            <span>
              {gt("Instructions")} · {pins.automatic.join(", ")}
            </span>
          ) : null}
        </div>
      ) : null}
      <div className="flex min-w-0 flex-wrap items-start gap-2">
        {editor ? (
          <SkillsAction
            opensDetail
            capability={editor.open}
            onClick={() => void adapter.openPins(editor.scope).then(feedback)}
          >
            {gt("Active prompt pins")}
          </SkillsAction>
        ) : null}
        {tab === "project" && harnesses.length > 0 ? (
          <details className="max-w-full">
            <summary className="cursor-pointer text-sm">{gt("Harness pins")}</summary>
            <div className="mt-2 flex flex-wrap items-start gap-2">
              {harnesses.map(({ driver, open }) => (
                <SkillsAction
                  key={driver}
                  opensDetail
                  capability={open}
                  onClick={() => void adapter.openPins("driver", driver).then(feedback)}
                >
                  {driver ? formatProviderDriverKindLabel(driver) : gt("Harness pins")}
                </SkillsAction>
              ))}
            </div>
          </details>
        ) : null}
        {tab === "thread" ? (
          <SkillsAction
            opensDetail
            capability={controls.openInstructions}
            onClick={() => void adapter.openInstructions().then(feedback)}
          >
            {gt("T3 instructions")}
          </SkillsAction>
        ) : null}
        {target.project && tab !== "connect" ? (
          <SkillsAction
            opensDetail
            capability={controls.openCheckout}
            onClick={() => void adapter.openCheckout(false).then(feedback)}
          >
            {gt("Inspect checkout pin")}
          </SkillsAction>
        ) : null}
        {!toolsTarget ? (
          tab === "connect" ? (
            <SkillsAction
              opensDetail
              capability={controls.openConnectTools}
              onClick={() => adapter.openConnectTools()}
            >
              {gt("Package tools")}
            </SkillsAction>
          ) : (
            <SkillsAction
              opensDetail
              capability={controls.openLocalTools}
              onClick={adapter.openLocalTools}
            >
              {gt("Package tools")}
            </SkillsAction>
          )
        ) : null}
        {tab === "connect" ? (
          <Button render={<Link to="/settings/ws-connect" />} size="xs" variant="ghost">
            {gt("Open Connect")}
          </Button>
        ) : null}
      </div>
    </>
  );
}
