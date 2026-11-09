import { ProviderDriverKind } from "@t3tools/contracts";
import {
  makePackageManagedProviderMaintenanceResolver,
  type PackageManagedProviderMaintenanceDefinition,
} from "@t3tools/provider-core/server/maintenanceResolver";

const isOmpCommandPath = (commandPath: string) => /(?:^|[\\/])omp(?:\.exe)?$/.test(commandPath);

export const ompMaintenanceDefinition: PackageManagedProviderMaintenanceDefinition = {
  provider: ProviderDriverKind.make("omp"),
  npmPackageName: "@oh-my-pi/pi-coding-agent",
  nativeUpdate: {
    args: ["update"],
    // OMP resolves its update target through PATH, even when launched by absolute path.
    env: (context) => {
      const { PATH, Path, path, ...env } = context.env;
      const commandPath = isOmpCommandPath(context.resolvedCommandPath)
        ? context.resolvedCommandPath
        : context.realCommandPath;
      const directory = commandPath.replace(/[\\/][^\\/]+$/, "");
      const lookupPath = PATH ?? Path ?? path;
      return {
        ...env,
        PATH: [directory, lookupPath]
          .filter(Boolean)
          .join(context.platform === "win32" ? ";" : ":"),
      };
    },
    isCommandPath: isOmpCommandPath,
    requiresCommandPath: true,
  },
};
export const ompMaintenance =
  makePackageManagedProviderMaintenanceResolver(ompMaintenanceDefinition);
