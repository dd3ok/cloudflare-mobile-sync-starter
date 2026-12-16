import { describe, expect, it } from "vitest";
import {
  createScopedRecordRecoverySchemas,
  recordApplyRequestSchema,
  recordPullResponseSchema,
} from "./recovery-records";

const target = { collection: "example-development-profile-v2", recordId: "profile-lineage" };
const context = {
  protocol: "recovery-v2-records-1",
  instanceId: "synthetic",
  databaseLineage: "db-1",
  accountGeneration: "account-1",
  recoveryGeneration: "a8a24f2f-70fa-41c1-b3d4-eab5ab4678dd",
};
const incarnation = "5e73fc0c-2944-4d5c-bf7f-9b09aec725ab";
const marker = {
  v: 2,
  accountSlotKey: "a".repeat(64),
  consent: null,
  head: {
    schema: "example.profile-lineage/v2",
    lineageId: "11111111-1111-4111-8111-111111111111",
    versionId: "22222222-2222-4222-8222-222222222222",
    ancestorVersionIds: [],
    writtenAt: "2026-09-14T00:00:00.000Z",
    value: { state: "deleted" },
  },
};
const create = {
  ...target,
  operationId: "operation-1",
  operation: "create",
  expectedErased: { incarnation, revision: 2 },
  payload: { opaque: "synthetic candidate" },
};
const active = {
  ...target,
  incarnation,
  revision: 3,
  cursor: 3,
  deleted: false,
  payload: create.payload,
  updatedAt: "2026-09-14T00:00:00.000Z",
};
const erased = { ...active, deleted: true, payload: null, marker };
const contract = createScopedRecordRecoverySchemas(target);

describe("explicit single-target record contract", () => {
  it("binds every command shape to one exact target without altering default notes exports", () => {
    const identity = { ...target, operationId: create.operationId, incarnation, baseRevision: 2 };
    for (const command of [
      create,
      { ...identity, operation: "update", payload: create.payload },
      { ...identity, operation: "erase" },
      { ...identity, operation: "retain", marker },
    ]) {
      const request = { context, command };
      expect(contract.recordApplyRequestSchema.parse(request)).toEqual(request);
      expect(recordApplyRequestSchema.safeParse(request).success).toBe(false);
      for (const other of [
        { collection: "example-production-profile-v2" },
        { recordId: "other" },
        { collection: "notes-v1" },
      ])
        expect(
          contract.recordApplyRequestSchema.safeParse({
            context,
            command: { ...command, ...other },
          }).success,
        ).toBe(false);
    }
    const old = recordApplyRequestSchema.parse({
      context,
      command: { ...create, collection: "notes-v1" },
    });
    const stillNotesOnly: "notes-v1" = old.command.collection;
    expect(stillNotesOnly).toBe("notes-v1");
  });

  it("binds accepted, conflict and terminal response identities", () => {
    for (const result of [
      { operationId: create.operationId, status: "accepted", replayed: false, record: active },
      { operationId: create.operationId, status: "accepted", replayed: true, record: erased },
      { operationId: create.operationId, status: "conflict", replayed: false, current: active },
      ...["pending", "incarnation_mismatch", "erased"].map((status) => ({
        ...target,
        operationId: create.operationId,
        incarnation,
        status,
      })),
    ]) {
      expect(contract.recordApplyResponseSchema.parse({ context, result })).toEqual({
        context,
        result,
      });
      const wrong =
        "record" in result
          ? { ...result, record: { ...result.record, recordId: "other" } }
          : "current" in result
            ? { ...result, current: { ...result.current, collection: "notes-v1" } }
            : { ...result, collection: "notes-v1" };
      expect(contract.recordApplyResponseSchema.safeParse({ context, result: wrong }).success).toBe(
        false,
      );
    }
  });

  it("scopes pull requests and rejects another record on a page from the same collection", () => {
    const request = { context, query: { cursor: 0, limit: 10, collection: target.collection } };
    expect(contract.recordPullRequestSchema.parse(request)).toEqual(request);
    const response = { context, response: { changes: [erased], nextCursor: 3, hasMore: false } };
    expect(contract.recordPullResponseSchema.parse(response)).toEqual(response);
    expect(recordPullResponseSchema.safeParse(response).success).toBe(false);
    expect(
      contract.recordPullRequestSchema.safeParse({
        ...request,
        query: { ...request.query, collection: "notes-v1" },
      }).success,
    ).toBe(false);
    expect(
      contract.recordPullResponseSchema.safeParse({
        context,
        response: { ...response.response, changes: [{ ...erased, recordId: "other" }] },
      }).success,
    ).toBe(false);
    expect(
      contract.recordPullResponseSchema.safeParse({
        context,
        response: { ...response.response, nextCursor: 4 },
      }).success,
    ).toBe(false);
  });

  it("rejects absent, malformed and extensible target configuration", () => {
    for (const bad of [
      null,
      {},
      { ...target, recordId: "" },
      { ...target, collection: "*" },
      { ...target, extra: true },
      { ...target, recordId: [target.recordId] },
    ]) {
      expect(() => createScopedRecordRecoverySchemas(bad)).toThrow();
    }
  });

  it("copies configuration so later caller changes do not widen the target", () => {
    const mutable = { ...target };
    const scoped = createScopedRecordRecoverySchemas(mutable);
    mutable.collection = "notes-v1";
    mutable.recordId = "other";
    expect(scoped.recordCommandSchema.parse(create)).toEqual(create);
    expect(scoped.recordCommandSchema.safeParse({ ...create, ...mutable }).success).toBe(false);
  });

  it("retains strict context, erased identity, marker and unknown-field checks", () => {
    for (const bad of [
      { context: { ...context, protocol: "recovery-v2" }, command: create },
      { context, command: { ...create, expectedErased: null, incarnation } },
      { context, command: { ...create, expectedErased: { incarnation, revision: 0 } } },
      {
        context,
        command: { ...create, expectedErased: { incarnation, revision: Number.MAX_SAFE_INTEGER } },
      },
      { context, command: { ...create, userId: "other-account" } },
    ])
      expect(contract.recordApplyRequestSchema.safeParse(bad).success).toBe(false);
    const retain = {
      ...target,
      operationId: create.operationId,
      operation: "retain",
      incarnation,
      baseRevision: 2,
      marker,
    };
    for (const badMarker of [
      { ...marker, consent: {} },
      { ...marker, head: { ...marker.head, value: { state: "deleted", hidden: "data" } } },
    ]) {
      expect(contract.recordCommandSchema.safeParse({ ...retain, marker: badMarker }).success).toBe(
        false,
      );
    }
  });
});
