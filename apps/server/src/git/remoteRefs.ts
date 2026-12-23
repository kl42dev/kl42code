import { parseGitRemoteRepository, sanitizeBranchFragment } from "@t3tools/shared/git";

import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";

/** A relative filesystem path can spell the normalized host/path of a different repository. */
export function remoteRepositoryKey(url: string) {
  if (parseGitRemoteRepository(url) === null) return `opaque:${url}`;
  const repository = `hosted:${sourceControlDefinitions.repositoryKeyFromRemote(url)}`;
  if (!URL.canParse(url)) return repository;
  const parsed = new URL(url);
  const port = parsed.protocol === "ssh:" && parsed.port === "22" ? "" : parsed.port;
  return `${repository}${port ? `:${parsed.protocol}${port}` : ""}${parsed.search}${parsed.hash}`;
}

export function pullRequestBranchNames(number: number, head: string) {
  const suffix = sanitizeBranchFragment(head);
  return {
    preferred: `t3code/pr-${number}/${suffix}`,
    flat: `t3code-pr-${number}-${suffix.replaceAll("/", "-")}`,
  };
}

// A tracking ref like github/fork/topic can belong to github or github/fork.
export function configuredUpstream(remoteName: string | null, mergeRef: string | null) {
  if (!remoteName || remoteName === "." || !mergeRef?.startsWith("refs/heads/")) return null;
  const branchName = mergeRef.slice("refs/heads/".length);
  return branchName ? { remoteName, branchName, upstreamRef: `${remoteName}/${branchName}` } : null;
}

export function publicationBranchName(
  branch: string,
  pushRemote: string,
  trackingRemote: string | null,
) {
  // Never strip a local branch prefix when that could publish over its own tracked base.
  if (trackingRemote === "." || trackingRemote === pushRemote) return branch;
  return parseRemoteRefWithRemoteNames(branch, [pushRemote])?.branchName ?? branch;
}

export function parseRemoteNamesInGitOrder(stdout: string): ReadonlyArray<string> {
  const remoteNames: Array<string> = [];
  for (const line of stdout.split("\n")) {
    const remoteName = line.trim();
    if (remoteName.length > 0) {
      remoteNames.push(remoteName);
    }
  }
  return remoteNames;
}

export function parseRemoteNames(stdout: string): ReadonlyArray<string> {
  return parseRemoteNamesInGitOrder(stdout).toSorted((a, b) => b.length - a.length);
}

export function parseRemoteRefWithRemoteNames(
  ref: string,
  remoteNames: ReadonlyArray<string>,
): { remoteRef: string; remoteName: string; branchName: string } | null {
  const trimmedRef = ref.trim();
  if (trimmedRef.length === 0) {
    return null;
  }

  for (const remoteName of remoteNames) {
    const remotePrefix = `${remoteName}/`;
    if (!trimmedRef.startsWith(remotePrefix)) {
      continue;
    }
    const branchName = trimmedRef.slice(remotePrefix.length).trim();
    if (branchName.length === 0) {
      return null;
    }
    return {
      remoteRef: trimmedRef,
      remoteName,
      branchName,
    };
  }

  return null;
}

export function extractBranchNameFromRemoteRef(
  ref: string,
  options?: {
    remoteName?: string | null;
    remoteNames?: ReadonlyArray<string>;
  },
): string {
  const normalized = ref.trim();
  if (normalized.length === 0) {
    return "";
  }

  if (normalized.startsWith("refs/remotes/")) {
    return extractBranchNameFromRemoteRef(normalized.slice("refs/remotes/".length), options);
  }

  const remoteNames = options?.remoteName ? [options.remoteName] : (options?.remoteNames ?? []);
  const parsedRemoteRef = parseRemoteRefWithRemoteNames(normalized, remoteNames);
  if (parsedRemoteRef) {
    return parsedRemoteRef.branchName;
  }

  const firstSlash = normalized.indexOf("/");
  if (firstSlash === -1) {
    return normalized;
  }
  return normalized.slice(firstSlash + 1).trim();
}
