import { z } from "zod";
import {
  collectionNameSchema,
  cursorSchema,
  jsonPayloadSchema,
  LIMITS,
  mutationIdSchema,
  recordIdSchema,
  recoveryContextSchema,
  retainedLineageTombstoneSchema,
} from "./index.js";

// Experimental, opt-in contract only. Parsing does not authenticate a context or authorize a write.
export const recordRecoveryContextSchema = recoveryContextSchema.extend({
  protocol: z.literal("recovery-v2-records-1"),
});
export const recordIncarnationSchema = z.string().uuid();
const positiveRevision = z.number().int().positive().safe();
// A live head reserves the final revision for erasure, including after recreation.
const erasableRevision = positiveRevision.max(Number.MAX_SAFE_INTEGER - 1);
const writableRevision = positiveRevision.max(Number.MAX_SAFE_INTEGER - 2);
const expectedErasedSchema = z
  .object({ incarnation: recordIncarnationSchema, revision: writableRevision })
  .strict();

// Reuse the reviewed payload-free marker envelope, without equating product lineage to incarnation.
export const recordRetainedMarkerSchema = retainedLineageTombstoneSchema.refine(
  (marker) => !marker.head.ancestorVersionIds.includes(marker.head.versionId),
  { message: "A retained marker cannot be its own ancestor" },
);

function schemasForTarget<C extends string, R extends z.ZodType<string>>(target: {
  collection: z.ZodLiteral<C>;
  recordId: R;
}) {
  const commandIdentity = { operationId: mutationIdSchema, ...target };
  const recordCommandSchema = z.discriminatedUnion("operation", [
    z
      .object({
        ...commandIdentity,
        operation: z.literal("create"),
        expectedErased: expectedErasedSchema.nullable(),
        payload: jsonPayloadSchema,
      })
      .strict(),
    z
      .object({
        ...commandIdentity,
        operation: z.literal("update"),
        incarnation: recordIncarnationSchema,
        baseRevision: writableRevision,
        payload: jsonPayloadSchema,
      })
      .strict(),
    z
      .object({
        ...commandIdentity,
        operation: z.literal("erase"),
        incarnation: recordIncarnationSchema,
        baseRevision: erasableRevision,
      })
      .strict(),
    z
      .object({
        ...commandIdentity,
        operation: z.literal("retain"),
        incarnation: recordIncarnationSchema,
        baseRevision: erasableRevision,
        marker: recordRetainedMarkerSchema,
      })
      .strict(),
  ]);

  const headIdentity = {
    ...target,
    incarnation: recordIncarnationSchema,
    revision: positiveRevision,
    cursor: z.number().int().positive().safe(),
    updatedAt: z.string().datetime({ offset: true }),
  };
  const activeHeadSchema = z
    .object({
      ...headIdentity,
      revision: erasableRevision,
      deleted: z.literal(false),
      payload: jsonPayloadSchema,
    })
    .strict();
  const erasedHeadSchema = z
    .object({
      ...headIdentity,
      deleted: z.literal(true),
      payload: z.null(),
      marker: recordRetainedMarkerSchema.optional(),
    })
    .strict();
  const recordHeadSchema = z.discriminatedUnion("deleted", [activeHeadSchema, erasedHeadSchema]);

  // An erased retry cannot carry its former accepted payload or a replacement record.
  const resultIdentity = { operationId: mutationIdSchema };
  const obsoleteTarget = { ...resultIdentity, ...target, incarnation: recordIncarnationSchema };
  const recordResultSchema = z.discriminatedUnion("status", [
    z
      .object({
        ...resultIdentity,
        status: z.literal("accepted"),
        replayed: z.boolean(),
        record: recordHeadSchema,
      })
      .strict(),
    z
      .object({
        ...resultIdentity,
        status: z.literal("conflict"),
        replayed: z.boolean(),
        current: activeHeadSchema.nullable(),
      })
      .strict(),
    z.object({ ...obsoleteTarget, status: z.literal("pending") }).strict(),
    z.object({ ...obsoleteTarget, status: z.literal("incarnation_mismatch") }).strict(),
    z.object({ ...obsoleteTarget, status: z.literal("erased") }).strict(),
  ]);

  const recordApplyRequestSchema = z
    .object({ context: recordRecoveryContextSchema, command: recordCommandSchema })
    .strict();
  const recordApplyResponseSchema = z
    .object({ context: recordRecoveryContextSchema, result: recordResultSchema })
    .strict();
  const recordPullRequestSchema = z
    .object({
      context: recordRecoveryContextSchema,
      query: z
        .object({
          cursor: cursorSchema,
          limit: z.number().int().positive().max(LIMITS.pullMaximum),
          collection: target.collection,
        })
        .strict(),
    })
    .strict();
  const recordPullResponseSchema = z
    .object({
      context: recordRecoveryContextSchema,
      response: z
        .object({
          changes: z.array(recordHeadSchema).max(LIMITS.pullMaximum),
          nextCursor: cursorSchema,
          hasMore: z.boolean(),
        })
        .strict()
        .superRefine((page, context) => {
          if (
            page.changes.some((head, index) => {
              const previous = page.changes[index - 1];
              return previous !== undefined && head.cursor <= previous.cursor;
            }) ||
            (page.changes.length > 0 && page.nextCursor !== page.changes.at(-1)?.cursor) ||
            (page.hasMore && page.changes.length === 0)
          ) {
            context.addIssue({ code: "custom", message: "Inconsistent record change page" });
          }
        }),
    })
    .strict();

  return Object.freeze({
    recordCommandSchema,
    recordHeadSchema,
    recordResultSchema,
    recordApplyRequestSchema,
    recordApplyResponseSchema,
    recordPullRequestSchema,
    recordPullResponseSchema,
  });
}

// Existing exports remain notes-only; importing this module never enables another target.
export const {
  recordCommandSchema,
  recordHeadSchema,
  recordResultSchema,
  recordApplyRequestSchema,
  recordApplyResponseSchema,
  recordPullRequestSchema,
  recordPullResponseSchema,
} = schemasForTarget({ collection: z.literal("notes-v1"), recordId: recordIdSchema });

/** Explicit wire-shape binding for one target supplied by trusted deployment configuration.
 * Never construct this from request/query parameters. It is not authentication, a retained
 * payload/consent policy, response correlation, an HTTP route, or record-store coverage.
 * Callers must implement those gates before enabling the selected target.
 */
export function createScopedRecordRecoverySchemas(value: unknown) {
  const policy = z
    .object({ collection: collectionNameSchema, recordId: recordIdSchema })
    .strict()
    .parse(value);
  return schemasForTarget({
    collection: z.literal(policy.collection),
    recordId: z.literal(policy.recordId),
  });
}

export type RecordRecoveryContext = z.infer<typeof recordRecoveryContextSchema>;
export type RecordCommand = z.infer<typeof recordCommandSchema>;
export type RecordHead = z.infer<typeof recordHeadSchema>;
export type RecordResult = z.infer<typeof recordResultSchema>;
export type RecordApplyRequest = z.infer<typeof recordApplyRequestSchema>;
export type RecordApplyResponse = z.infer<typeof recordApplyResponseSchema>;
export type RecordPullRequest = z.infer<typeof recordPullRequestSchema>;
export type RecordPullResponse = z.infer<typeof recordPullResponseSchema>;
