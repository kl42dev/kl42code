import { resolveDefaultBaseDir } from "@t3tools/shared/defaultHome";
import { LEGACY_HOME_DIRNAME } from "@t3tools/shared/brand";
import * as NodePath from "@effect/platform-node/NodePath";
import * as Effect from "effect/Effect";
import * as DesktopPreReadyFileSystem from "./DesktopPreReadyFileSystem.ts";
import { isKl42Build } from "./DesktopBrand.ts";
import * as Option from "effect/Option";

export type JoinPath = (first: string, ...segments: string[]) => string;

function normalizeConfiguredBaseDir(t3Home: Option.Option<string>): Option.Option<string> {
  if (Option.isNone(t3Home)) {
    return Option.none();
  }
  const trimmed = t3Home.value.trim();
  return trimmed.length > 0 ? Option.some(trimmed) : Option.none();
}

export function resolveDesktopBaseDir(input: {
  readonly homeDirectory: string;
  readonly joinPath: JoinPath;
  readonly t3Home: Option.Option<string>;
}): string {
  return Option.getOrElse(normalizeConfiguredBaseDir(input.t3Home), () =>
    // Clerk registration and early Linux settings must finish before Electron becomes ready.
    isKl42Build
      ? Effect.runSync(
          resolveDefaultBaseDir(input.homeDirectory).pipe(
            Effect.provide([DesktopPreReadyFileSystem.layer, NodePath.layer]),
          ),
        )
      : input.joinPath(input.homeDirectory, LEGACY_HOME_DIRNAME),
  );
}

export function resolveDesktopStateDir(input: {
  readonly baseDir: string;
  readonly isDevelopment: boolean;
  readonly joinPath: JoinPath;
  readonly t3Home: Option.Option<string>;
}): string {
  const useDevSubdir =
    input.isDevelopment && Option.isNone(normalizeConfiguredBaseDir(input.t3Home));
  return input.joinPath(input.baseDir, useDevSubdir ? "dev" : "userdata");
}
