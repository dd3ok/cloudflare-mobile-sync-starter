import { pullChanges, pushMutations } from "../../apps/worker/src/sync-repository.ts";
import {
  recoveryPullRequestSchema,
  recoveryPushRequestSchema,
} from "../../packages/api-contract/src/index.ts";
import { localAccountDatabase } from "./account-connection.mjs";

// Local transport fixture: session selection is trusted synthetic setup, not HTTP auth.
// Record deletion stays rejected until independent incarnation/erasure coverage is implemented.
export function connectRecoverySync(lab, sessionId) {
  return {
    async send(request) {
      try {
        if (request.method === "GET" && request.path === "/v2/recovery/context") {
          return { status: 200, body: lab.recoveryContext(sessionId) };
        }
        if (request.method === "POST" && request.path === "/v2/sync/push") {
          const body = recoveryPushRequestSchema.parse(request.body);
          if (
            body.request.mutations.some(
              (item) => item.operation !== "put" || item.collection !== "notes-v1",
            )
          ) {
            return { status: 501, body: { code: "ERASURE_COVERAGE_REQUIRED" } };
          }
          const result = await lab.withRecoveryContext(
            sessionId,
            body.context,
            async (sqlite, userId) => ({
              results: await pushMutations(
                localAccountDatabase(sqlite),
                userId,
                body.request.mutations,
              ),
            }),
          );
          return { status: 200, body: result };
        }
        if (request.method === "POST" && request.path === "/v2/sync/pull") {
          const body = recoveryPullRequestSchema.parse(request.body);
          const result = await lab.withRecoveryContext(sessionId, body.context, (sqlite, userId) =>
            pullChanges(
              localAccountDatabase(sqlite),
              userId,
              body.request.cursor,
              body.request.limit,
              body.request.collection,
            ),
          );
          return { status: 200, body: result };
        }
        return { status: 404, body: { code: "UNSUPPORTED_RECOVERY_ROUTE" } };
      } catch (error) {
        if (/incarnation transport coverage/.test(String(error)))
          return { status: 501, body: { code: "ERASURE_COVERAGE_REQUIRED" } };
        if (/Recovery fenced|pending deletion|Unwitnessed/.test(String(error))) {
          return { status: 409, body: { code: "RECOVERY_REQUIRED" } };
        }
        if (/Session rejected/.test(String(error)))
          return { status: 401, body: { code: "AUTHENTICATION_REQUIRED" } };
        throw error;
      }
    },
  };
}
