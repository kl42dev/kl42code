import * as Context from "effect/Context";
import type { ThreadTaskStopIssuer } from "./ThreadTaskStopService.ts";

/** Optional issuer for exact provider and Force targets. */
export class ThreadTaskProviderStopIssuer extends Context.Service<
  ThreadTaskProviderStopIssuer,
  ThreadTaskStopIssuer
>()("t3/orchestration-v2/ThreadTaskProviderStopIssuer") {}
