import { expect, it } from "@effect/vitest";
import { EnvironmentId, ExecutionEnvironmentDescriptor } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Duration from "effect/Duration";
import * as TestClock from "effect/testing/TestClock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as PeerLinks from "./PeerLinks.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { descriptorOf, layerLinkingEnvironment } from "./PeerLinks.testkit.ts";

const encodeDescriptor = Schema.encodeSync(ExecutionEnvironmentDescriptor);

it.effect(
  "pulls direct routes with peer tokens while retaining partial failures and skipping saved links",
  () =>
    Effect.gen(function* () {
      const stalledProbe = yield* Deferred.make<void>();
      const minted: string[] = [];
      const contacted: string[] = [];
      const http = HttpClient.make((request) =>
        Effect.gen(function* () {
          const url = new URL(request.url);
          const id = url.hostname.split(".").at(-1)!;
          contacted.push(id);
          if (url.hostname === "100.80.1.8") {
            yield* Deferred.succeed(stalledProbe, undefined);
            return yield* Effect.never;
          }
          if (url.pathname === "/.well-known/t3/environment") {
            return HttpClientResponse.fromWeb(
              request,
              id === "4"
                ? new Response(null, { status: 503 })
                : Response.json(encodeDescriptor(descriptorOf(id, `Machine ${id}`))),
            );
          }
          expect(url.pathname).toBe("/api/auth/peer-pairing-token");
          expect(request.headers.authorization).toBe(`Bearer fixture-${id}`);
          minted.push(id);
          return HttpClientResponse.fromWeb(
            request,
            id === "2"
              ? new Response(null, { status: 403 })
              : id === "3"
                ? new Response(null, { status: 404 })
                : Response.json({
                    id: "credential",
                    credential: "one-time-fixture",
                    expiresAt: "2099-01-01T00:05:00Z",
                  }),
          );
        }),
      );
      const context = yield* layerLinkingEnvironment(
        descriptorOf("here", "Here"),
        undefined,
        undefined,
        undefined,
        Layer.succeed(HttpClient.HttpClient, http),
      ).pipe(Layer.build);
      const links = Context.get(context, PeerLinks.PeerLinks);
      const sql = Context.get(context, SqlClient.SqlClient);
      const secrets = Context.get(context, ServerSecretStore.ServerSecretStore);
      for (const id of ["1", "2", "3", "4", "5", "6", "7", "8"]) {
        yield* secrets.set(`secret-${id}`, new TextEncoder().encode(`fixture-${id}`));
        const urls =
          id === "6"
            ? [
                "http://127.0.0.1:3773",
                "http://[::ffff:127.0.0.1]:3773",
                "http://localhost.:3773",
                "http://0.0.0.0:3773",
              ]
            : [
                ...(id === "8" ? ["http://100.80.1.8:3773"] : []),
                `http://100.80.0.${id}:3773`,
                "http://127.0.0.1:3773",
              ];
        yield* sql`INSERT INTO peer_environment_links (environment_id, secret_name, label, urls_json, access, linked_at, expires_at, fenced)
      VALUES (${id}, ${`secret-${id}`}, ${`Machine ${id}`}, ${JSON.stringify(urls)}, ${id === "7" ? "auto" : "full-access"}, '2026-01-01T00:00:00Z', '2099-01-01T00:00:00Z', 1)`;
      }
      const exporting = yield* links
        .exportTransfer({
          excludeEnvironmentIds: [EnvironmentId.make("5")],
        })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(stalledProbe);
      yield* TestClock.adjust(Duration.seconds(10));
      const result = yield* Fiber.join(exporting);
      expect(minted.sort()).toEqual(["1", "2", "3", "8"]);
      expect(contacted).not.toContain("5");
      expect(result.transfer?.environments).toEqual(
        ["1", "8"].map((id) => ({
          environmentId: id,
          label: `Machine ${id}`,
          routes: [
            ...(id === "8" ? [{ kind: "other", url: "http://100.80.1.8:3773" }] : []),
            { kind: "other", url: `http://100.80.0.${id}:3773` },
          ],
          pairingCode: "one-time-fixture",
          expiresAt: "2099-01-01T00:05:00.000Z",
        })),
      );
      expect(result.unavailable.map(({ environmentId }) => environmentId).sort()).toEqual([
        "2",
        "3",
        "4",
        "6",
        "7",
      ]);
      expect(result.excludedCount).toBe(1);
      expect(
        result.unavailable.find(({ environmentId }) => environmentId === "2")?.reason,
      ).toContain("Re-link with sharing allowed");
      expect(
        result.unavailable.find(({ environmentId }) => environmentId === "3")?.reason,
      ).toContain("Update");
    }).pipe(Effect.scoped),
);
