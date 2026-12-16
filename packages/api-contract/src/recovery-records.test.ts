import { describe, expect, it } from "vitest";
import { LIMITS, pushRequestSchema, recoveryPushRequestSchema } from "./index";
import {
  type RecordApplyRequest,
  type RecordHead,
  recordApplyRequestSchema,
  recordApplyResponseSchema,
  recordHeadSchema,
  recordPullRequestSchema,
  recordPullResponseSchema,
} from "./recovery-records";

const context = {
  protocol: "recovery-v2-records-1" as const,
  instanceId: "synthetic",
  databaseLineage: "app-1",
  accountGeneration: "account-1",
  recoveryGeneration: "a8a24f2f-70fa-41c1-b3d4-eab5ab4678dd",
};
const incarnation = "5e73fc0c-2944-4d5c-bf7f-9b09aec725ab";
const identity = {
  operationId: "operation-1",
  collection: "notes-v1" as const,
  recordId: "note-1",
};
const create = {
  ...identity,
  operation: "create" as const,
  expectedErased: null,
  payload: { text: "draft" },
};
const update = {
  ...identity,
  operation: "update" as const,
  incarnation,
  baseRevision: 1,
  payload: { text: "edit" },
};
const erase = { ...identity, operation: "erase" as const, incarnation, baseRevision: 2 };
const active: RecordHead = {
  collection: "notes-v1",
  recordId: "note-1",
  incarnation,
  revision: 1,
  cursor: 1,
  deleted: false,
  payload: { text: "draft" },
  updatedAt: "2026-09-13T00:00:00.000Z",
};
const erased: RecordHead = { ...active, revision: 2, cursor: 2, deleted: true, payload: null };
const without = (value: object, key: string) =>
  Object.fromEntries(Object.entries(value).filter(([name]) => name !== key));
const request = (command: unknown) => ({ context, command });
const response = (result: unknown) => ({ context, result });

describe("isolated record recovery contract", () => {
  it("accepts explicit first creation, conditional recreation, update and erase without rewriting", () => {
    const commands = [
      create,
      { ...create, expectedErased: { incarnation, revision: 2 } },
      update,
      erase,
    ];
    for (const command of commands) {
      const parsed: RecordApplyRequest = recordApplyRequestSchema.parse(request(command));
      expect(parsed).toEqual(request(command));
    }
  });

  it("requires explicit creation intent and server-assigned incarnation", () => {
    for (const command of [
      without(create, "expectedErased"),
      { ...create, incarnation },
      { ...create, baseRevision: 0 },
      { ...create, expectedErased: {} },
      { ...create, expectedErased: { incarnation } },
      { ...create, expectedErased: { incarnation, revision: 2, payload: "old content" } },
      { ...create, expectedErased: { incarnation: "invented", revision: 2 } },
    ])
      expect(recordApplyRequestSchema.safeParse(request(command)).success).toBe(false);
  });

  it("requires incarnation and CAS on update and erase; never accepts legacy put/delete", () => {
    for (const command of [
      without(update, "incarnation"),
      without(erase, "baseRevision"),
      { ...update, incarnation: null },
      { ...erase, incarnation: "not-a-uuid" },
      { ...update, operation: "put" },
      { ...erase, operation: "delete" },
      { ...erase, payload: null },
      { ...erase, tombstone: {} },
    ])
      expect(recordApplyRequestSchema.safeParse(request(command)).success).toBe(false);
  });

  it("rejects unknown or injected ownership fields at every request level", () => {
    for (const value of [
      { ...request(create), userId: "other" },
      { ...request(create), context: { ...context, userId: "other" } },
      request({ ...create, userId: "other" }),
      request({ ...erase, accountGeneration: "other" }),
      request({ ...create, expectedErased: { incarnation, revision: 2, userId: "other" } }),
    ])
      expect(recordApplyRequestSchema.safeParse(value).success).toBe(false);
  });

  it("requires every context field and the exact separate protocol", () => {
    for (const key of Object.keys(context)) {
      expect(
        recordApplyRequestSchema.safeParse({ command: create, context: without(context, key) })
          .success,
      ).toBe(false);
      expect(
        recordApplyRequestSchema.safeParse({ command: create, context: { ...context, [key]: "" } })
          .success,
      ).toBe(false);
    }
    for (const protocol of ["v1", "recovery-v2", "recovery-v2-records-2", null]) {
      expect(
        recordApplyRequestSchema.safeParse({ command: create, context: { ...context, protocol } })
          .success,
      ).toBe(false);
    }
  });

  it("rejects batches rather than assigning partial-success or duplicate-ID semantics", () => {
    for (const value of [
      request([create]),
      { context, commands: [create, create] },
      { ...request(create), commands: [create] },
      { context, request: { mutations: [create] } },
    ]) {
      expect(recordApplyRequestSchema.safeParse(value).success).toBe(false);
    }
  });

  it("bounds identifiers and rejects collections outside the initial notes coverage", () => {
    for (const command of [
      { ...create, collection: "profiles" },
      { ...create, collection: "Notes V1" },
      { ...create, recordId: "" },
      { ...create, recordId: "a".repeat(LIMITS.recordIdLength + 1) },
      { ...create, operationId: "has spaces" },
      { ...create, operationId: "a".repeat(LIMITS.mutationIdLength + 1) },
    ])
      expect(recordApplyRequestSchema.safeParse(request(command)).success).toBe(false);
  });

  it("reserves revision increment space without rejecting a final readable head", () => {
    const finalLiveRevision = Number.MAX_SAFE_INTEGER - 1;
    expect(
      recordApplyRequestSchema.safeParse(request({ ...update, baseRevision: finalLiveRevision }))
        .success,
    ).toBe(false);
    expect(
      recordApplyRequestSchema.safeParse(
        request({ ...create, expectedErased: { incarnation, revision: finalLiveRevision } }),
      ).success,
    ).toBe(false);
    expect(
      recordApplyRequestSchema.safeParse(
        request({ ...update, baseRevision: finalLiveRevision - 1 }),
      ).success,
    ).toBe(true);
    expect(
      recordApplyRequestSchema.safeParse(
        request({ ...create, expectedErased: { incarnation, revision: finalLiveRevision - 1 } }),
      ).success,
    ).toBe(true);
    expect(recordHeadSchema.safeParse({ ...active, revision: finalLiveRevision }).success).toBe(
      true,
    );
    expect(
      recordHeadSchema.safeParse({ ...active, revision: Number.MAX_SAFE_INTEGER }).success,
    ).toBe(false);
    for (const revision of [
      0,
      -1,
      1.5,
      "1",
      NaN,
      Infinity,
      Number.MAX_SAFE_INTEGER,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(
        recordApplyRequestSchema.safeParse(request({ ...update, baseRevision: revision })).success,
      ).toBe(false);
      expect(
        recordApplyRequestSchema.safeParse(
          request({ ...create, expectedErased: { incarnation, revision } }),
        ).success,
      ).toBe(false);
    }
    expect(
      recordApplyRequestSchema.safeParse(
        request({ ...erase, baseRevision: Number.MAX_SAFE_INTEGER - 1 }),
      ).success,
    ).toBe(true);
    expect(
      recordHeadSchema.safeParse({ ...erased, revision: Number.MAX_SAFE_INTEGER }).success,
    ).toBe(true);
  });

  it("keeps JSON byte/depth limits and rejects missing or non-JSON payloads", () => {
    let deep: unknown = "leaf";
    for (let i = 0; i <= LIMITS.jsonDepth; i++) deep = [deep];
    const cyclic: unknown[] = [];
    cyclic.push(cyclic);
    for (const payload of [
      undefined,
      NaN,
      new Date(),
      cyclic,
      deep,
      "한".repeat(LIMITS.payloadBytes / 3),
    ]) {
      expect(recordApplyRequestSchema.safeParse(request({ ...create, payload })).success).toBe(
        false,
      );
    }
    expect(recordApplyRequestSchema.safeParse(request(without(create, "payload"))).success).toBe(
      false,
    );
    expect(recordApplyRequestSchema.safeParse(request({ ...create, payload: null })).success).toBe(
      true,
    );
  });

  it("keeps v1 and the previous experimental v2 contract unchanged and mutually distinct", () => {
    const legacy = {
      mutations: [
        {
          mutationId: "old-1",
          collection: "notes-v1",
          recordId: "old-1",
          operation: "put",
          baseRevision: 0,
          payload: {},
        },
      ],
    };
    expect(pushRequestSchema.safeParse(legacy).success).toBe(true);
    expect(
      recoveryPushRequestSchema.safeParse({
        context: { ...context, protocol: "recovery-v2" },
        request: legacy,
      }).success,
    ).toBe(true);
    expect(recoveryPushRequestSchema.safeParse({ context, request: legacy }).success).toBe(false);
    expect(recoveryPushRequestSchema.safeParse(request(create)).success).toBe(false);
    expect(recordApplyRequestSchema.safeParse({ context, request: legacy }).success).toBe(false);
    expect(pushRequestSchema.safeParse({ mutations: [create] }).success).toBe(false);
  });

  it("accepts distinct outcomes and forbids content in pending, mismatched or erased results", () => {
    for (const result of [
      { operationId: identity.operationId, status: "accepted", replayed: false, record: active },
      { operationId: identity.operationId, status: "accepted", replayed: true, record: erased },
      { operationId: identity.operationId, status: "conflict", replayed: false, current: active },
      { operationId: identity.operationId, status: "conflict", replayed: true, current: null },
    ])
      expect(recordApplyResponseSchema.safeParse(response(result)).success).toBe(true);
    for (const status of ["pending", "incarnation_mismatch", "erased"]) {
      const result = { ...identity, incarnation, status };
      expect(recordApplyResponseSchema.safeParse(response(result)).success).toBe(true);
      for (const extra of [
        { payload: "old content" },
        { record: active },
        { current: active },
        { replayed: true },
      ]) {
        expect(recordApplyResponseSchema.safeParse(response({ ...result, ...extra })).success).toBe(
          false,
        );
      }
    }
  });

  it("rejects identity-free heads, erased payloads and erased conflict snapshots", () => {
    for (const head of [
      without(active, "incarnation"),
      { ...erased, payload: active.payload },
      { ...active, revision: 0 },
      { ...active, cursor: 0 },
      { ...active, userId: "other" },
    ]) {
      expect(recordHeadSchema.safeParse(head).success).toBe(false);
    }
    expect(
      recordApplyResponseSchema.safeParse(
        response({ operationId: "op-1", status: "conflict", replayed: true, current: erased }),
      ).success,
    ).toBe(false);
    expect(
      recordApplyResponseSchema.safeParse({
        ...response({ operationId: "op-1", status: "accepted", replayed: false, record: active }),
        userId: "other",
      }).success,
    ).toBe(false);
  });

  it("requires bounded, non-coerced pull query fields and a valid context", () => {
    const query = { cursor: 0, limit: LIMITS.pullMaximum, collection: "notes-v1" };
    expect(recordPullRequestSchema.parse({ context, query })).toEqual({ context, query });
    for (const invalid of [
      {},
      { ...query, cursor: "0" },
      { ...query, cursor: -1 },
      { ...query, limit: 0 },
      { ...query, limit: LIMITS.pullMaximum + 1 },
      { ...query, collection: "profiles" },
      { ...query, userId: "other" },
    ]) {
      expect(recordPullRequestSchema.safeParse({ context, query: invalid }).success).toBe(false);
    }
    expect(
      recordPullRequestSchema.safeParse({ context: { ...context, protocol: "recovery-v2" }, query })
        .success,
    ).toBe(false);
  });

  it("validates pull order and progress without leaking erased content", () => {
    const page = { changes: [active, erased], nextCursor: 2, hasMore: false };
    expect(recordPullResponseSchema.safeParse({ context, response: page }).success).toBe(true);
    expect(
      recordPullResponseSchema.safeParse({
        context,
        response: { changes: [], nextCursor: 10, hasMore: false },
      }).success,
    ).toBe(true);
    for (const invalid of [
      { ...page, changes: [erased, active] },
      { ...page, changes: [active, active] },
      { ...page, nextCursor: 3 },
      { changes: [], nextCursor: 0, hasMore: true },
      { ...page, changes: [{ ...erased, payload: active.payload }] },
      {
        ...page,
        changes: Array.from({ length: LIMITS.pullMaximum + 1 }, (_, i) => ({
          ...active,
          cursor: i + 1,
        })),
        nextCursor: LIMITS.pullMaximum + 1,
      },
    ])
      expect(recordPullResponseSchema.safeParse({ context, response: invalid }).success).toBe(
        false,
      );
  });
});
