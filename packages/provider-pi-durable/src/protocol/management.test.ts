import { expect, it } from "@effect/vitest";

import { makeJsonlFramer, encodeFrame, MAX_FRAME_BYTES } from "./jsonl.ts";
import { authenticateProof, makeProof, negotiateVersions, V1_OFFER } from "./management.ts";

it.each([2, 3])("keeps management v1 usable against data major %d in either direction", (major) => {
  const peer = { ...V1_OFFER, data: [{ major, minor: 0, features: [] }] };
  const expected = { management: 1, data: { state: "incompatible", reason: "no-common-major" } };
  expect(negotiateVersions(V1_OFFER, peer)).toEqual(expected);
  expect(negotiateVersions(peer, V1_OFFER)).toEqual(expected);
});

it("negotiates the lower minor and only common features and checks both peers' requirements", () => {
  const host = { ...V1_OFFER, data: [{ major: 1, minor: 4, features: ["observe", "page"] }] };
  const client = {
    ...V1_OFFER,
    data: [{ major: 1, minor: 2, features: ["observe", "upload"] }],
    requiredFeatures: ["observe"],
  };
  expect(negotiateVersions(host, client)).toEqual({
    management: 1,
    data: { state: "compatible", version: { major: 1, minor: 2, features: ["observe"] } },
  });
  expect(negotiateVersions({ ...host, requiredFeatures: ["page"] }, client).data).toEqual({
    state: "incompatible",
    reason: "missing-required-feature",
  });
  expect(negotiateVersions({ ...host, management: [2] }, client).management).toBeNull();
});

it("binds each proof to its direction, peer offers, identity, and fresh nonces", () => {
  const key = Buffer.alloc(32, 1);
  const transcript = {
    instanceId: "example",
    epoch: "11111111-1111-4111-8111-111111111111",
    clientNonce: "a".repeat(64),
    hostNonce: "b".repeat(64),
    clientOffer: V1_OFFER,
    hostOffer: V1_OFFER,
  };
  const proof = makeProof(key, "host", transcript);
  expect(authenticateProof(key, "host", transcript, proof)).toBe(true);
  expect(authenticateProof(key, "client", transcript, proof)).toBe(false);
  for (const change of [
    { instanceId: "different" },
    { epoch: "22222222-2222-4222-8222-222222222222" },
    { clientNonce: "c".repeat(64) },
    { hostNonce: "d".repeat(64) },
    { clientOffer: { ...V1_OFFER, requiredFeatures: ["observe"] } },
    { hostOffer: { ...V1_OFFER, management: [2] } },
  ]) {
    expect(authenticateProof(key, "host", { ...transcript, ...change }, proof)).toBe(false);
  }
});

it("enforces the JSONL byte limit on partial, complete and outgoing frames", () => {
  const receive = makeJsonlFramer(() => undefined);
  receive(Buffer.alloc(MAX_FRAME_BYTES, 0x20));
  expect(() => receive(Buffer.from("x"))).toThrow(expect.objectContaining({ code: "frame-limit" }));
  expect(() =>
    makeJsonlFramer(() => undefined)(Buffer.from(`${" ".repeat(MAX_FRAME_BYTES + 1)}\n`)),
  ).toThrow(expect.objectContaining({ code: "frame-limit" }));
  expect(() => encodeFrame({ text: "é".repeat(MAX_FRAME_BYTES / 2) })).toThrow(
    expect.objectContaining({ code: "frame-limit" }),
  );
});

it("decodes fragmented UTF-8 and rejects invalid UTF-8 without replacement", () => {
  const received: unknown[] = [];
  const receive = makeJsonlFramer((frame) => received.push(frame));
  const bytes = encodeFrame({ text: "é" });
  const split = bytes.indexOf(0xc3) + 1;
  receive(bytes.subarray(0, split));
  receive(Buffer.concat([bytes.subarray(split), encodeFrame({ text: "next" })]));
  expect(received).toEqual([{ text: "é" }, { text: "next" }]);
  expect(() => receive(Buffer.from([0xff, 0x0a]))).toThrow(
    expect.objectContaining({ code: "invalid-frame" }),
  );
});
