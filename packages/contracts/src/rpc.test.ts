import { describe, expect, it } from "vite-plus/test";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import skillsInventory from "./__fixtures__/skillsS1Inventory.json" with { type: "json" };
import skillsLibrary from "./__fixtures__/skillsS1Library.json" with { type: "json" };
import skillsPins from "./__fixtures__/skillsS1Pins.json" with { type: "json" };
import { AssetCreateUrlResult, AttachmentCreateUploadUrlResult } from "./assets.ts";
import { clientRpcRequiredScopes } from "./clientRpcPermissions.ts";
import { LibraryCheckoutPin } from "./libraryRpc.ts";
import { GatewayMutation } from "./modelGateway.ts";
import { ORCHESTRATION_V2_WS_METHODS } from "./orchestrationV2.ts";
import { SKILLS_S1_WS_METHODS, WS_METHODS, WsRpcGroup } from "./rpc.ts";
import * as Ops from "./skillOperations.ts";
import {
  SourceControlDiscoveryResult,
  SourceControlProviderDiscoveryItem,
  VcsDiscoveryItem,
} from "./sourceControl.ts";

const encodeGatewayMutation = Schema.encodeSync(GatewayMutation);
const getProjectHarnessPinsRpc = WsRpcGroup.requests.get(
  WS_METHODS.activePromptsGetProjectHarnessPins,
);
const setProjectHarnessPinsRpc = WsRpcGroup.requests.get(
  WS_METHODS.activePromptsSetProjectHarnessPins,
);
const decodeGetProjectHarnessPinsInput =
  getProjectHarnessPinsRpc === undefined
    ? undefined
    : Schema.decodeUnknownSync(getProjectHarnessPinsRpc.payloadSchema);
const decodeGetProjectHarnessPinsResult =
  getProjectHarnessPinsRpc === undefined
    ? undefined
    : Schema.decodeUnknownSync(getProjectHarnessPinsRpc.successSchema);
const decodeSetProjectHarnessPinsInput =
  setProjectHarnessPinsRpc === undefined
    ? undefined
    : Schema.decodeUnknownSync(setProjectHarnessPinsRpc.payloadSchema);
const decodeSetProjectHarnessPinsResult =
  setProjectHarnessPinsRpc === undefined
    ? undefined
    : Schema.decodeUnknownSync(setProjectHarnessPinsRpc.successSchema);

describe("WebSocket RPC contracts", () => {
  it("keeps the Git settings advisory additive on source control discovery", () => {
    const rpc = WsRpcGroup.requests.get(WS_METHODS.serverDiscoverSourceControl);
    if (rpc === undefined) throw new Error("server.discoverSourceControl is not registered");
    const decode = Schema.decodeUnknownSync(Schema.toCodecJson(rpc.successSchema));
    const encode = Schema.encodeSync(Schema.toCodecJson(SourceControlDiscoveryResult));
    const decodeLegacy = Schema.decodeUnknownSync(
      Schema.toCodecJson(
        Schema.Struct({
          versionControlSystems: Schema.Array(VcsDiscoveryItem),
          sourceControlProviders: Schema.Array(SourceControlProviderDiscoveryItem),
        }),
      ),
    );
    const base = {
      versionControlSystems: [
        {
          kind: "git",
          label: "Git",
          executable: "git",
          implemented: true,
          status: "available",
          version: Option.some("git version 2.30.0"),
          detail: Option.none(),
          installHint: "Install Git.",
        },
      ],
      sourceControlProviders: [],
    } as const satisfies SourceControlDiscoveryResult;
    const advised = { ...base, gitAdvisory: "settings-channel-unavailable" } as const;
    const wire = encode(advised);
    expect(decode(wire)).toEqual(advised);
    expect(decodeLegacy(wire)).toEqual(base);
    expect(decode(encode(base))).toEqual(base);
  });

  it("requires orchestration read only when checkout inspect carries a thread", () => {
    const method = WS_METHODS.libraryInspectCheckout;
    expect(clientRpcRequiredScopes(method, skillsLibrary.inspect)).toEqual(["filesystem:read"]);
    expect(clientRpcRequiredScopes(method, skillsLibrary.inspectThread)).toEqual([
      "filesystem:read",
      "orchestration:read",
    ]);
  });

  it("decodes both checkout inspect payloads and preserves the old response shape", () => {
    const rpc = WsRpcGroup.requests.get(WS_METHODS.libraryInspectCheckout);
    if (rpc === undefined) throw new Error("library.inspectCheckout is not registered");
    const decodeInput = Schema.decodeUnknownSync(rpc.payloadSchema);
    expect(decodeInput(skillsLibrary.inspect)).toEqual(skillsLibrary.inspect);
    expect(decodeInput(skillsLibrary.inspectThread)).toEqual(skillsLibrary.inspectThread);

    const decodePin = Schema.decodeUnknownSync(rpc.successSchema);
    const decodeBeforeS1 = Schema.decodeUnknownSync(
      LibraryCheckoutPin.mapFields(Struct.omit(["checkoutState"])),
    );
    expect(decodePin(skillsLibrary.oldInspection)).toEqual(skillsLibrary.oldInspection);
    expect(decodePin(skillsLibrary.readyInspection)).toEqual(skillsLibrary.readyInspection);
    expect(decodePin(skillsLibrary.missingInspection)).toEqual(skillsLibrary.missingInspection);
    expect(decodeBeforeS1(skillsLibrary.readyInspection)).toEqual(skillsLibrary.oldInspection);
  });

  it("keeps the S1 method names stable across packages", () => {
    expect(SKILLS_S1_WS_METHODS).toEqual({
      skillsListInventory: "skills.listInventory",
      skillsReadFile: "skills.readFile",
      activePromptsGetProjectHarnessPins: "activePrompts.getProjectHarnessPins",
      activePromptsSetProjectHarnessPins: "activePrompts.setProjectHarnessPins",
      libraryListSkillSummaries: "library.listSkillSummaries",
    });
  });

  it("registers skills.listInventory and skills.readFile with their scopes and schemas", () => {
    expect(clientRpcRequiredScopes(WS_METHODS.skillsListInventory, skillsInventory.first)).toEqual([
      "orchestration:read",
    ]);
    expect(clientRpcRequiredScopes(WS_METHODS.skillsReadFile, skillsInventory.read)).toEqual([
      "orchestration:read",
      "filesystem:read",
    ]);

    const listRpc = WsRpcGroup.requests.get(WS_METHODS.skillsListInventory);
    if (listRpc === undefined) throw new Error("skills.listInventory is not registered");
    const decodeListInput = Schema.decodeUnknownSync(listRpc.payloadSchema);
    const decodeListSuccess = Schema.decodeUnknownSync(listRpc.successSchema);
    expect(decodeListInput(skillsInventory.first)).toEqual(skillsInventory.first);
    expect(decodeListInput(skillsInventory.next)).toEqual(skillsInventory.next);
    expect(decodeListSuccess(skillsInventory.page)).toEqual(skillsInventory.page);
    expect(decodeListSuccess(skillsInventory.final)).toEqual(skillsInventory.final);

    const readRpc = WsRpcGroup.requests.get(WS_METHODS.skillsReadFile);
    if (readRpc === undefined) throw new Error("skills.readFile is not registered");
    const decodeReadInput = Schema.decodeUnknownSync(readRpc.payloadSchema);
    const decodeReadSuccess = Schema.decodeUnknownSync(readRpc.successSchema);
    expect(decodeReadInput(skillsInventory.read)).toEqual(skillsInventory.read);
    expect(decodeReadSuccess(skillsInventory.found)).toEqual(skillsInventory.found);
    expect(decodeReadSuccess(skillsInventory.truncated)).toEqual(skillsInventory.truncated);
    expect(decodeReadSuccess(skillsInventory.invalidUtf8)).toEqual(skillsInventory.invalidUtf8);
    for (const unavailable of skillsInventory.unavailable) {
      expect(decodeReadSuccess(unavailable)).toEqual(unavailable);
    }
  });

  it("registers all five placement operations with the existing wire schemas and scope floors", () => {
    const reads = ["orchestration:read", "filesystem:read"];
    const writes = [...reads, "filesystem:write"];
    const cases = [
      [
        "skillsPreviewOperation",
        "skills.previewOperation",
        Ops.SkillPreviewOperationInput,
        Ops.SkillOperationPreviewResult,
        reads,
      ],
      [
        "skillsApplyOperation",
        "skills.applyOperation",
        Ops.SkillApplyOperationInput,
        Ops.SkillOperationApplyResult,
        writes,
      ],
      [
        "skillsPreviewUndo",
        "skills.previewUndo",
        Ops.SkillPreviewUndoInput,
        Ops.SkillOperationPreviewResult,
        reads,
      ],
      [
        "skillsApplyUndo",
        "skills.applyUndo",
        Ops.SkillApplyUndoInput,
        Ops.SkillOperationApplyResult,
        writes,
      ],
      [
        "skillsListOperations",
        "skills.listOperations",
        Ops.SkillListOperationsInput,
        Ops.SkillListOperationsResult,
        reads,
      ],
    ] as const;

    for (const [key, method, payload, success, scopes] of cases) {
      expect(WS_METHODS).toHaveProperty(key, method);
      const rpc = WsRpcGroup.requests.get(method);
      if (rpc === undefined) throw new Error(`${method} is not registered`);
      expect(rpc.payloadSchema).toBe(payload);
      expect(rpc.successSchema).toBe(success);
      const refusal = { _tag: "SkillOperationError", reason: "review-invalid" };
      const decodeError = Schema.decodeUnknownSync(rpc.errorSchema);
      expect(decodeError(refusal)).toMatchObject(refusal);
      const denied = {
        _tag: "EnvironmentAuthorizationError",
        message: "Denied",
        requiredScope: "orchestration:read",
      };
      expect(decodeError(denied)).toMatchObject(denied);
      for (const operationClass of Ops.SkillOperationClass.literals) {
        expect(clientRpcRequiredScopes(method, { operationClass })).toEqual(scopes);
      }
    }
  });

  it("registers the project harness pin RPCs with settings:write scope and frozen pin codecs", () => {
    expect(WS_METHODS.activePromptsGetProjectHarnessPins).toBe(
      SKILLS_S1_WS_METHODS.activePromptsGetProjectHarnessPins,
    );
    expect(WS_METHODS.activePromptsSetProjectHarnessPins).toBe(
      SKILLS_S1_WS_METHODS.activePromptsSetProjectHarnessPins,
    );
    expect(clientRpcRequiredScopes(WS_METHODS.activePromptsGetProjectHarnessPins, {})).toEqual([
      "settings:write",
    ]);
    expect(clientRpcRequiredScopes(WS_METHODS.activePromptsSetProjectHarnessPins, {})).toEqual([
      "settings:write",
    ]);

    if (
      decodeGetProjectHarnessPinsInput === undefined ||
      decodeGetProjectHarnessPinsResult === undefined ||
      decodeSetProjectHarnessPinsInput === undefined ||
      decodeSetProjectHarnessPinsResult === undefined
    ) {
      throw new Error("Project harness pin RPCs are not registered");
    }
    expect(decodeGetProjectHarnessPinsInput(skillsPins.read)).toEqual(skillsPins.read);
    expect(decodeGetProjectHarnessPinsResult(skillsPins.lockedPage)).toEqual(skillsPins.lockedPage);
    expect(decodeSetProjectHarnessPinsInput(skillsPins.add)).toEqual(skillsPins.add);
    expect(decodeSetProjectHarnessPinsResult(skillsPins.written)).toEqual(skillsPins.written);
  });

  it("redacts model gateway key input, including full malformed RPC payloads", () => {
    const decode = Schema.decodeUnknownResult(GatewayMutation);
    const key = SecureRandom.uuidV4Unsafe();
    const decoded = Result.getOrThrow(
      decode({ operation: "replaceVendorKey", vendor: "glm", key }),
    );
    expect(decoded.operation).toBe("replaceVendorKey");
    if (decoded.operation !== "replaceVendorKey") throw new Error("Expected a key mutation.");
    expect(Redacted.isRedacted(decoded.key)).toBe(true);
    expect(JSON.stringify(decoded).includes(key)).toBe(false);
    expect(encodeGatewayMutation(decoded).operation).toBe("replaceVendorKey");

    for (const payload of [
      { operation: "replaceVendorKey", vendor: "unknown", key },
      { operation: "replaceVendorKey", vendor: "glm", key: { value: key } },
      { operation: "replaceVendorKey", vendor: "glm", key: `bad\n${key}` },
      key,
    ]) {
      const result = decode(payload);
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) expect(result.failure.message.includes(key)).toBe(false);
    }
  });

  it("only accepts asset and upload URLs on their own server routes", () => {
    const decodeAsset = Schema.decodeUnknownExit(AssetCreateUrlResult);
    const decodeUpload = Schema.decodeUnknownExit(AttachmentCreateUploadUrlResult);
    const expiresAt = 10_000;

    expect(
      Exit.isSuccess(
        decodeAsset({ relativeUrl: "/api/assets/token.sig/my%20file.png", expiresAt }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decodeUpload({
          relativeUrl: "/api/attachments/upload/token.sig",
          expiresAt,
          attachmentId: "attachment",
        }),
      ),
    ).toBe(true);

    for (const relativeUrl of [
      "data:text/plain,hello",
      "file:///tmp/document",
      "https://other.example/document",
      "//other.example/document",
      "/api/assets/token/../../../other",
    ]) {
      expect(Exit.isFailure(decodeAsset({ relativeUrl, expiresAt }))).toBe(true);
      expect(
        Exit.isFailure(decodeUpload({ relativeUrl, expiresAt, attachmentId: "attachment" })),
      ).toBe(true);
    }
  });

  it("rejects server-internal commands sent to dispatchCommand", () => {
    const dispatchCommand = WsRpcGroup.requests.get(ORCHESTRATION_V2_WS_METHODS.dispatchCommand);
    if (dispatchCommand === undefined) throw new Error("dispatchCommand is not registered");
    const decode = Schema.decodeUnknownExit(dispatchCommand.payloadSchema);

    expect(
      Exit.isFailure(
        decode({
          type: "checkpoint.rollback.fail",
          commandId: "forged-rollback-failure",
          threadId: "thread-1",
          requestId: "rollback-1",
          message: "Forged failure.",
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decode({
          type: "checkpoint.rollback",
          commandId: "rollback-1",
          threadId: "thread-1",
          scopeId: "scope-1",
          checkpointId: "checkpoint-1",
        }),
      ),
    ).toBe(true);
  });

  it("lets the server pick a new worktree's folder", () => {
    const createWorktree = WsRpcGroup.requests.get(WS_METHODS.vcsCreateWorktree);
    if (createWorktree === undefined) throw new Error("vcs.createWorktree is not registered");
    const decode = Schema.decodeUnknownExit(createWorktree.payloadSchema);
    const request = { cwd: "/repo", refName: "main", newRefName: "feature/x" };

    expect(Exit.isSuccess(decode({ ...request, path: null }))).toBe(true);
    expect(Exit.isFailure(decode({ ...request, path: "/repo/.git/hooks" }))).toBe(true);
  });
});
