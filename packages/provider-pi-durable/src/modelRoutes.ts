// @effect-diagnostics nodeBuiltinImport:off -- destination digests hash canonical route tuples with node:crypto.
import * as NodeCrypto from "node:crypto";

export type PiDurableRouteId =
  | "openai-responses-v1"
  | "custom-responses-v1"
  | "custom-chat-v1"
  | "openrouter-chat-v1"
  | "kimi-coding-chat-candidate-v1"
  | "zai-coding-chat-candidate-v1";

export type PiDurableVendor = "openai" | "openai-compatible" | "openrouter" | "kimi-coding" | "zai";

export type PiDurableRouteApi = "openai-responses" | "openai-completions";

export type PiDurableRoutePathSuffix = "/responses" | "/chat/completions";

export type PiDurableRouteCandidateState = "official" | "custom" | "requires-qualification";

export type PiDurablePricingClass = "official" | "custom" | "reported-eligible";

export type PiDurableBillingMode = "pay-per-use" | "subscription";

export type PiDurableThinkingLevel =
  | "off"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";

interface PiDurableRouteSpecBase {
  readonly routeId: PiDurableRouteId;
  readonly vendor: PiDurableVendor;
  readonly api: PiDurableRouteApi;
  readonly pathSuffix: PiDurableRoutePathSuffix;
  readonly method: "POST";
  readonly authKind: "bearer-key";
  readonly pricingClass: PiDurablePricingClass;
  readonly defaultBilling: PiDurableBillingMode;
  readonly reportedCostEligible: boolean;
}

export interface PiDurableBuiltInRouteSpec extends PiDurableRouteSpecBase {
  readonly candidateState: "official" | "requires-qualification";
  readonly canonicalBase: string;
  readonly expectedFullUrl: string;
}

export interface PiDurableCustomRouteSpec extends PiDurableRouteSpecBase {
  readonly candidateState: "custom";
  readonly canonicalBase: null;
  readonly expectedFullUrl: null;
}

export type PiDurableRouteSpec = PiDurableBuiltInRouteSpec | PiDurableCustomRouteSpec;

export interface PiDurableResolvedRoute extends PiDurableRouteSpecBase {
  readonly candidateState: PiDurableRouteCandidateState;
  readonly canonicalBase: string;
  readonly expectedFullUrl: string;
  readonly billing: PiDurableBillingMode;
}

export type PiDurableRouteInput =
  | {
      readonly routeId: PiDurableRouteId | (string & {});
      readonly vendor?: PiDurableVendor | (string & {});
      readonly endpoint?: string;
      readonly billing?: PiDurableBillingMode | (string & {});
    }
  | {
      readonly routeId?: undefined;
      readonly vendor: PiDurableVendor | (string & {});
      readonly endpoint?: string;
      readonly billing?: PiDurableBillingMode | (string & {});
    };

export type PiDurableRouteErrorReason = "unsupported-route" | "invalid-endpoint";

export type PiDurableRouteResult =
  | { readonly ok: true; readonly route: PiDurableResolvedRoute }
  | { readonly ok: false; readonly reason: PiDurableRouteErrorReason; readonly detail: string };

export type PiDurableCanonicalBaseResult =
  | { readonly ok: true; readonly canonicalBase: string }
  | { readonly ok: false; readonly reason: "invalid-endpoint"; readonly detail: string };

export type PiDurableDestinationRoute = Pick<
  PiDurableResolvedRoute,
  "routeId" | "vendor" | "canonicalBase" | "expectedFullUrl"
>;

export interface PiDurableDestinationDigestInput {
  readonly environmentId: string;
  readonly instanceId: string;
  readonly route: PiDurableDestinationRoute;
}

export interface PiDurableCatalogInputRow {
  readonly modelId: string;
  readonly name: string;
  readonly vendor?: string;
  readonly api?: string;
  readonly modelType?: string;
  readonly images: boolean;
  readonly thinking: readonly string[];
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
}

export interface PiDurableCatalogModel {
  readonly vendor: PiDurableVendor;
  readonly slug: string;
  readonly modelId: string;
  readonly name: string;
  readonly isCustom: boolean;
  readonly images: boolean;
  readonly thinking: readonly PiDurableThinkingLevel[];
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
}

export interface PiDurableCatalogShapeInput {
  readonly route: PiDurableResolvedRoute;
  readonly rows: readonly PiDurableCatalogInputRow[];
  readonly priorityModelIds?: readonly string[];
  readonly qualifiedRoutes?: ReadonlySet<PiDurableRouteId> | ReadonlySet<string>;
  readonly maxBytes?: number;
}

export type PiDurableCatalogShapeResult =
  | {
      readonly ok: true;
      readonly models: readonly PiDurableCatalogModel[];
      readonly omittedCount: number;
      readonly trafficEligible: boolean;
    }
  | { readonly ok: false; readonly reason: "invalid-catalog"; readonly detail: string };

const MAX_ENDPOINT_LENGTH = 512;
const MAX_MODEL_NAME_LENGTH = 96;
const MAX_SLUG_LENGTH = 256;
const MIN_CUSTOM_CATALOG_MODELS = 1;
const MAX_CUSTOM_CATALOG_MODELS = 32;
const MAX_STAGED_CATALOG_INPUT_ROWS = 4096;
const MAX_PRIORITY_MODEL_IDS = 128;
const MAX_CATALOG_MODELS = 128;
const MAX_CATALOG_BYTES = 256 * 1024;
const DESTINATION_DIGEST_VERSION = "pi-durable-destination-v1";

const MODEL_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,191}$/;
const CUSTOM_MODEL_NAME_PATTERN = /^[^\p{Cc}\s][^\p{Cc}]*$/u;
const UNICODE_CONTROL_PATTERN = /\p{Cc}/u;
const HTTPS_SCHEME_PATTERN = /^https:\/\//i;
const FORBIDDEN_ENDPOINT_CHARS_PATTERN = /[?#\\@]/;
const FORBIDDEN_PERCENT_ENCODED_PATTERN = /%(?:2f|5c|2e|00)/i;

const THINKING_LEVEL_SET: ReadonlySet<string> = new Set<PiDurableThinkingLevel>([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

const FORBIDDEN_CREDENTIAL_KEYS: ReadonlySet<string> = new Set([
  "apikey",
  "api_key",
  "credential",
  "credentials",
  "token",
  "accesstoken",
  "access_token",
  "secret",
  "password",
  "authorization",
  "authheader",
  "auth_header",
  "headers",
]);

const UTF8_ENCODER = new TextEncoder();

export const PI_DURABLE_ROUTE_SPECS = Object.freeze({
  "openai-responses-v1": Object.freeze({
    routeId: "openai-responses-v1",
    vendor: "openai",
    api: "openai-responses",
    canonicalBase: "https://api.openai.com/v1",
    pathSuffix: "/responses",
    expectedFullUrl: "https://api.openai.com/v1/responses",
    method: "POST",
    authKind: "bearer-key",
    candidateState: "official",
    pricingClass: "official",
    defaultBilling: "pay-per-use",
    reportedCostEligible: false,
  }),
  "custom-responses-v1": Object.freeze({
    routeId: "custom-responses-v1",
    vendor: "openai",
    api: "openai-responses",
    canonicalBase: null,
    pathSuffix: "/responses",
    expectedFullUrl: null,
    method: "POST",
    authKind: "bearer-key",
    candidateState: "custom",
    pricingClass: "custom",
    defaultBilling: "pay-per-use",
    reportedCostEligible: false,
  }),
  "custom-chat-v1": Object.freeze({
    routeId: "custom-chat-v1",
    vendor: "openai-compatible",
    api: "openai-completions",
    canonicalBase: null,
    pathSuffix: "/chat/completions",
    expectedFullUrl: null,
    method: "POST",
    authKind: "bearer-key",
    candidateState: "custom",
    pricingClass: "custom",
    defaultBilling: "pay-per-use",
    reportedCostEligible: false,
  }),
  "openrouter-chat-v1": Object.freeze({
    routeId: "openrouter-chat-v1",
    vendor: "openrouter",
    api: "openai-completions",
    canonicalBase: "https://openrouter.ai/api/v1",
    pathSuffix: "/chat/completions",
    expectedFullUrl: "https://openrouter.ai/api/v1/chat/completions",
    method: "POST",
    authKind: "bearer-key",
    candidateState: "official",
    pricingClass: "reported-eligible",
    defaultBilling: "pay-per-use",
    reportedCostEligible: true,
  }),
  "kimi-coding-chat-candidate-v1": Object.freeze({
    routeId: "kimi-coding-chat-candidate-v1",
    vendor: "kimi-coding",
    api: "openai-completions",
    canonicalBase: "https://api.kimi.com/coding/v1",
    pathSuffix: "/chat/completions",
    expectedFullUrl: "https://api.kimi.com/coding/v1/chat/completions",
    method: "POST",
    authKind: "bearer-key",
    candidateState: "requires-qualification",
    pricingClass: "official",
    defaultBilling: "subscription",
    reportedCostEligible: false,
  }),
  "zai-coding-chat-candidate-v1": Object.freeze({
    routeId: "zai-coding-chat-candidate-v1",
    vendor: "zai",
    api: "openai-completions",
    canonicalBase: "https://api.z.ai/api/coding/paas/v4",
    pathSuffix: "/chat/completions",
    expectedFullUrl: "https://api.z.ai/api/coding/paas/v4/chat/completions",
    method: "POST",
    authKind: "bearer-key",
    candidateState: "requires-qualification",
    pricingClass: "official",
    defaultBilling: "subscription",
    reportedCostEligible: false,
  }),
} as const satisfies Record<PiDurableRouteId, PiDurableRouteSpec>);

function invalidEndpoint(detail: string) {
  return { ok: false, reason: "invalid-endpoint", detail } as const;
}

function unsupportedRoute(detail: string) {
  return { ok: false, reason: "unsupported-route", detail } as const;
}

function invalidCatalog(detail: string) {
  return { ok: false, reason: "invalid-catalog", detail } as const;
}

function hasAsciiControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function hasForbiddenCredentialInput(input: object): boolean {
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined && FORBIDDEN_CREDENTIAL_KEYS.has(key.toLowerCase())) {
      return true;
    }
  }
  return false;
}

function isBillingMode(value: string): value is PiDurableBillingMode {
  return value === "pay-per-use" || value === "subscription";
}

function isRouteId(value: string): value is PiDurableRouteId {
  return Object.hasOwn(PI_DURABLE_ROUTE_SPECS, value);
}

export function canonicalizePiDurableHttpsBase(raw: string): PiDurableCanonicalBaseResult {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_ENDPOINT_LENGTH) {
    return invalidEndpoint(`Endpoint must be a string of length 1..${MAX_ENDPOINT_LENGTH}.`);
  }
  if (hasAsciiControlChar(raw)) {
    return invalidEndpoint("Endpoint must not contain ASCII control characters.");
  }
  if (/\s/u.test(raw)) {
    return invalidEndpoint("Endpoint must not contain whitespace.");
  }
  if (!HTTPS_SCHEME_PATTERN.test(raw)) {
    return invalidEndpoint("Endpoint must start with https://.");
  }
  if (FORBIDDEN_ENDPOINT_CHARS_PATTERN.test(raw)) {
    return invalidEndpoint("Endpoint must not contain query, fragment, backslash, or '@'.");
  }
  if (FORBIDDEN_PERCENT_ENCODED_PATTERN.test(raw)) {
    return invalidEndpoint("Endpoint must not contain percent-encoded '/', '\\', '.', or NUL.");
  }

  const afterScheme = raw.slice("https://".length);
  if (afterScheme.length === 0 || afterScheme.startsWith("/")) {
    return invalidEndpoint("Endpoint must include a host after https://.");
  }
  const pathStart = afterScheme.indexOf("/");
  if (pathStart !== -1) {
    const rawPath = afterScheme.slice(pathStart);
    if (rawPath.includes("//")) {
      return invalidEndpoint("Endpoint path must not contain empty segments.");
    }
    const withoutTrailingSlash = rawPath.endsWith("/") ? rawPath.slice(0, -1) : rawPath;
    if (withoutTrailingSlash.length > 0) {
      for (const segment of withoutTrailingSlash.slice(1).split("/")) {
        if (segment === "" || segment === "." || segment === "..") {
          return invalidEndpoint("Endpoint path must not contain '.', '..', or empty segments.");
        }
      }
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return invalidEndpoint("Endpoint is not a valid HTTPS URL.");
  }

  if (
    parsed.protocol !== "https:" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.hostname.length === 0 ||
    parsed.origin === "null" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    return invalidEndpoint("Endpoint must be a valid HTTPS origin without credentials or query.");
  }

  const pathname = parsed.pathname.endsWith("/") ? parsed.pathname.slice(0, -1) : parsed.pathname;
  const canonicalBase = `${parsed.origin}${pathname}`;
  if (canonicalBase.length > MAX_ENDPOINT_LENGTH) {
    return invalidEndpoint(`Canonical endpoint exceeds ${MAX_ENDPOINT_LENGTH} characters.`);
  }
  return { ok: true, canonicalBase };
}

function buildBuiltInRoute(
  spec: PiDurableBuiltInRouteSpec,
  billing: PiDurableBillingMode | undefined,
): PiDurableRouteResult {
  if (billing !== undefined && billing !== spec.defaultBilling) {
    return unsupportedRoute(`Route '${spec.routeId}' requires billing '${spec.defaultBilling}'.`);
  }
  return {
    ok: true,
    route: {
      ...spec,
      billing: spec.defaultBilling,
    },
  };
}

function buildCustomRoute(
  spec: PiDurableCustomRouteSpec,
  canonicalBase: string,
  billing: PiDurableBillingMode | undefined,
): PiDurableRouteResult {
  return {
    ok: true,
    route: {
      ...spec,
      canonicalBase,
      expectedFullUrl: `${canonicalBase}${spec.pathSuffix}`,
      billing: billing ?? spec.defaultBilling,
    },
  };
}

export function resolvePiDurableRoute(input: PiDurableRouteInput): PiDurableRouteResult {
  if (typeof input !== "object" || input === null) {
    return unsupportedRoute("Route input must be an object.");
  }
  if (hasForbiddenCredentialInput(input)) {
    return unsupportedRoute("Route configuration must not include credentials or auth headers.");
  }

  let billing: PiDurableBillingMode | undefined;
  if (input.billing !== undefined) {
    if (typeof input.billing !== "string" || !isBillingMode(input.billing)) {
      return unsupportedRoute("Unsupported billing mode.");
    }
    billing = input.billing;
  }

  if (input.routeId !== undefined) {
    if (typeof input.routeId !== "string" || !isRouteId(input.routeId)) {
      return unsupportedRoute("Unsupported Pi Durable route.");
    }
    const spec = PI_DURABLE_ROUTE_SPECS[input.routeId];
    if (input.vendor !== undefined && input.vendor !== spec.vendor) {
      return unsupportedRoute("Route vendor does not match the selected route.");
    }
    if (spec.candidateState === "custom") {
      if (input.endpoint === undefined) {
        return invalidEndpoint("Custom route requires an explicit HTTPS endpoint.");
      }
      const canonical = canonicalizePiDurableHttpsBase(input.endpoint);
      if (!canonical.ok) return canonical;
      if (
        spec.routeId === "custom-responses-v1" &&
        canonical.canonicalBase === PI_DURABLE_ROUTE_SPECS["openai-responses-v1"].canonicalBase
      ) {
        return invalidEndpoint(
          "Official OpenAI base must use route 'openai-responses-v1', not 'custom-responses-v1'.",
        );
      }
      return buildCustomRoute(spec, canonical.canonicalBase, billing);
    }
    if (input.endpoint !== undefined) {
      return invalidEndpoint("Built-in routes do not accept an explicit endpoint.");
    }
    return buildBuiltInRoute(spec, billing);
  }

  if (typeof input.vendor !== "string") {
    return unsupportedRoute("Route selection requires an allowlisted routeId or vendor.");
  }

  switch (input.vendor) {
    case "openai": {
      const officialSpec = PI_DURABLE_ROUTE_SPECS["openai-responses-v1"];
      if (input.endpoint === undefined) {
        return buildBuiltInRoute(officialSpec, billing);
      }
      const canonical = canonicalizePiDurableHttpsBase(input.endpoint);
      if (!canonical.ok) return canonical;
      if (canonical.canonicalBase === officialSpec.canonicalBase) {
        return buildBuiltInRoute(officialSpec, billing);
      }
      return buildCustomRoute(
        PI_DURABLE_ROUTE_SPECS["custom-responses-v1"],
        canonical.canonicalBase,
        billing,
      );
    }
    case "openai-compatible": {
      if (input.endpoint === undefined) {
        return invalidEndpoint("Vendor 'openai-compatible' requires an explicit HTTPS endpoint.");
      }
      const canonical = canonicalizePiDurableHttpsBase(input.endpoint);
      if (!canonical.ok) return canonical;
      return buildCustomRoute(
        PI_DURABLE_ROUTE_SPECS["custom-chat-v1"],
        canonical.canonicalBase,
        billing,
      );
    }
    case "openrouter": {
      if (input.endpoint !== undefined) {
        return invalidEndpoint("Vendor 'openrouter' does not accept an explicit endpoint.");
      }
      return buildBuiltInRoute(PI_DURABLE_ROUTE_SPECS["openrouter-chat-v1"], billing);
    }
    case "kimi-coding": {
      if (input.endpoint !== undefined) {
        return invalidEndpoint("Vendor 'kimi-coding' does not accept an explicit endpoint.");
      }
      return buildBuiltInRoute(PI_DURABLE_ROUTE_SPECS["kimi-coding-chat-candidate-v1"], billing);
    }
    case "zai": {
      if (input.endpoint !== undefined) {
        return invalidEndpoint("Vendor 'zai' does not accept an explicit endpoint.");
      }
      return buildBuiltInRoute(PI_DURABLE_ROUTE_SPECS["zai-coding-chat-candidate-v1"], billing);
    }
    default:
      return unsupportedRoute("Unsupported Pi Durable vendor.");
  }
}

export function computePiDurableDestinationDigest({
  environmentId,
  instanceId,
  route,
}: PiDurableDestinationDigestInput): string {
  return NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify([
        DESTINATION_DIGEST_VERSION,
        environmentId,
        instanceId,
        route.routeId,
        route.vendor,
        route.canonicalBase,
        route.expectedFullUrl,
      ]),
    )
    .digest("hex");
}

export function isOpenRouterDynamicAlias(modelId: string): boolean {
  const normalized = modelId.toLowerCase();
  return normalized === "openrouter/auto" || normalized === "auto" || normalized.includes(":");
}

function validateThinkingLevels(
  thinking: readonly string[],
): readonly PiDurableThinkingLevel[] | null {
  if (!Array.isArray(thinking) || thinking.length > THINKING_LEVEL_SET.size) return null;
  const seen = new Set<string>();
  const validated: PiDurableThinkingLevel[] = [];
  for (const level of thinking) {
    if (typeof level !== "string" || !THINKING_LEVEL_SET.has(level) || seen.has(level)) {
      return null;
    }
    seen.add(level);
    validated.push(level as PiDurableThinkingLevel);
  }
  return validated;
}

function isValidTokenBounds(contextWindow: number, maxOutputTokens: number): boolean {
  return (
    typeof contextWindow === "number" &&
    typeof maxOutputTokens === "number" &&
    Number.isSafeInteger(contextWindow) &&
    Number.isSafeInteger(maxOutputTokens) &&
    contextWindow > 0 &&
    maxOutputTokens > 0 &&
    maxOutputTokens <= contextWindow
  );
}

function normalizeOfficialName(name: string): string | null {
  if (typeof name !== "string" || UNICODE_CONTROL_PATTERN.test(name)) return null;
  const trimmed = name.trim();
  if (trimmed.length === 0) return null;
  let capped = trimmed.slice(0, MAX_MODEL_NAME_LENGTH);
  if (capped.length === MAX_MODEL_NAME_LENGTH) {
    const lastCode = capped.charCodeAt(capped.length - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      capped = capped.slice(0, -1);
    }
  }
  capped = capped.trimEnd();
  if (capped.length === 0 || !CUSTOM_MODEL_NAME_PATTERN.test(capped)) return null;
  return capped;
}

function validateCustomName(name: string): string | null {
  if (
    typeof name !== "string" ||
    name.length === 0 ||
    name.length > MAX_MODEL_NAME_LENGTH ||
    !CUSTOM_MODEL_NAME_PATTERN.test(name)
  ) {
    return null;
  }
  return name;
}

function compareSlugCodeUnits(left: PiDurableCatalogModel, right: PiDurableCatalogModel): number {
  return left.slug < right.slug ? -1 : left.slug > right.slug ? 1 : 0;
}

function buildCatalogModel(
  route: PiDurableResolvedRoute,
  row: PiDurableCatalogInputRow,
  name: string,
  thinking: readonly PiDurableThinkingLevel[],
  isCustom: boolean,
): PiDurableCatalogModel | null {
  if (typeof row.modelId !== "string" || !MODEL_ID_PATTERN.test(row.modelId)) return null;
  if (typeof row.images !== "boolean") return null;
  if (!isValidTokenBounds(row.contextWindow, row.maxOutputTokens)) return null;
  const slug = `${route.vendor}/${row.modelId}`;
  if (slug.length > MAX_SLUG_LENGTH) return null;
  return {
    vendor: route.vendor,
    slug,
    modelId: row.modelId,
    name,
    isCustom,
    images: row.images,
    thinking,
    contextWindow: row.contextWindow,
    maxOutputTokens: row.maxOutputTokens,
  };
}

// D1 openai overrides store no model declarations; only custom-chat-v1 validates a 1..32 declared list.
function usesDeclaredCatalog(route: PiDurableResolvedRoute): boolean {
  return route.routeId === "custom-chat-v1";
}

export function shapePiDurableCatalog({
  route,
  rows,
  priorityModelIds,
  qualifiedRoutes,
  maxBytes = MAX_CATALOG_BYTES,
}: PiDurableCatalogShapeInput): PiDurableCatalogShapeResult {
  if (!Array.isArray(rows)) {
    return invalidCatalog("Catalog rows must be an array.");
  }
  if (
    priorityModelIds !== undefined &&
    (!Array.isArray(priorityModelIds) || priorityModelIds.length > MAX_PRIORITY_MODEL_IDS)
  ) {
    return invalidCatalog(
      `Catalog priorityModelIds must contain at most ${MAX_PRIORITY_MODEL_IDS} entries.`,
    );
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > MAX_CATALOG_BYTES) {
    return invalidCatalog(`Catalog byte budget must be an integer in 1..${MAX_CATALOG_BYTES}.`);
  }

  const declared = usesDeclaredCatalog(route);
  if (declared) {
    if (rows.length < MIN_CUSTOM_CATALOG_MODELS || rows.length > MAX_CUSTOM_CATALOG_MODELS) {
      return invalidCatalog(
        `Custom catalog must declare ${MIN_CUSTOM_CATALOG_MODELS}..${MAX_CUSTOM_CATALOG_MODELS} models.`,
      );
    }
  } else if (rows.length > MAX_STAGED_CATALOG_INPUT_ROWS) {
    return invalidCatalog(
      `Staged catalog input must contain at most ${MAX_STAGED_CATALOG_INPUT_ROWS} rows.`,
    );
  }

  const survivingById = new Map<string, PiDurableCatalogModel>();

  if (declared) {
    for (const row of rows) {
      if (typeof row !== "object" || row === null) {
        return invalidCatalog("Custom catalog contains a malformed row.");
      }
      if (row.vendor !== undefined && row.vendor !== route.vendor) {
        return invalidCatalog("Custom catalog row vendor does not match route.");
      }
      if (row.api !== undefined && row.api !== route.api) {
        return invalidCatalog("Custom catalog row API does not match route.");
      }
      if (row.modelType !== undefined && row.modelType !== "chat") {
        return invalidCatalog("Custom catalog row modelType must be 'chat'.");
      }
      const name = validateCustomName(row.name);
      if (name === null) {
        return invalidCatalog("Custom catalog contains an invalid model name.");
      }
      const thinking = validateThinkingLevels(row.thinking);
      if (thinking === null) {
        return invalidCatalog("Custom catalog contains invalid thinking levels.");
      }
      const model = buildCatalogModel(route, row, name, thinking, true);
      if (model === null) {
        return invalidCatalog("Custom catalog contains an invalid model entry.");
      }
      if (survivingById.has(model.modelId)) {
        return invalidCatalog("Custom catalog contains duplicate model IDs.");
      }
      survivingById.set(model.modelId, model);
    }
  } else {
    for (const row of rows) {
      if (typeof row !== "object" || row === null) continue;
      if (row.vendor !== undefined && row.vendor !== route.vendor) continue;
      if (row.modelType !== "chat" || row.api !== route.api) continue;
      if (typeof row.modelId !== "string" || !MODEL_ID_PATTERN.test(row.modelId)) continue;
      if (route.routeId === "openrouter-chat-v1" && isOpenRouterDynamicAlias(row.modelId)) continue;
      const name = normalizeOfficialName(row.name);
      if (name === null) continue;
      const thinking = validateThinkingLevels(row.thinking);
      if (thinking === null) continue;
      const model = buildCatalogModel(route, row, name, thinking, false);
      if (model === null) continue;
      if (survivingById.has(model.modelId)) {
        return invalidCatalog("Official catalog contains duplicate surviving model IDs.");
      }
      survivingById.set(model.modelId, model);
    }
    if (survivingById.size === 0) {
      return invalidCatalog("Catalog has no surviving eligible chat models.");
    }
  }

  const prioritizedModels: PiDurableCatalogModel[] = [];
  const prioritized = new Set<string>();
  if (priorityModelIds !== undefined) {
    for (const modelId of priorityModelIds) {
      if (typeof modelId !== "string" || prioritized.has(modelId)) continue;
      const match = survivingById.get(modelId);
      if (match === undefined) continue;
      prioritized.add(modelId);
      prioritizedModels.push(match);
    }
  }

  const remaining: PiDurableCatalogModel[] = [];
  for (const [modelId, model] of survivingById) {
    if (!prioritized.has(modelId)) {
      remaining.push(model);
    }
  }
  remaining.sort(compareSlugCodeUnits);

  const admitted: PiDurableCatalogModel[] = [];
  // Track exact UTF-8 byte length of `${JSON.stringify(admitted)}\n` (`[]\n` = 3 bytes).
  let totalBytes = 3;
  let capped = false;
  for (const group of [prioritizedModels, remaining]) {
    for (const candidate of group) {
      if (admitted.length >= MAX_CATALOG_MODELS) {
        capped = true;
        break;
      }
      const itemBytes = UTF8_ENCODER.encode(JSON.stringify(candidate)).byteLength;
      const separatorBytes = admitted.length === 0 ? 0 : 1;
      if (totalBytes + separatorBytes + itemBytes > maxBytes) {
        capped = true;
        break;
      }
      admitted.push(candidate);
      totalBytes += separatorBytes + itemBytes;
    }
    if (capped) break;
  }

  if (admitted.length === 0) {
    return invalidCatalog("Catalog byte budget cannot fit any eligible model.");
  }

  const trafficEligible =
    route.candidateState !== "requires-qualification" ||
    (qualifiedRoutes?.has(route.routeId) ?? false);

  return {
    ok: true,
    models: admitted,
    omittedCount: survivingById.size - admitted.length,
    trafficEligible,
  };
}
