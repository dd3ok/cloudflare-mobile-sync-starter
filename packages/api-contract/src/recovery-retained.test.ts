import { describe, expect, it } from "vitest";
import { retainedLineageTombstoneSchema } from "./index";
import {
  recordCommandSchema,
  recordHeadSchema,
  recordRetainedMarkerSchema,
} from "./recovery-records";

const incarnation = "11111111-1111-4111-8111-111111111111";
const marker = {
  v: 1,
  accountSlotKey: "a".repeat(64),
  head: {
    schema: "synthetic-lineage-v1",
    lineageId: "22222222-2222-4222-8222-222222222222",
    versionId: "33333333-3333-4333-8333-333333333333",
    ancestorVersionIds: ["44444444-4444-4444-8444-444444444444"],
    writtenAt: "2026-09-14T00:00:00.000Z",
    value: { state: "deleted" },
  },
  consent: null,
};
const command = {
  operation: "retain",
  operationId: "retain-1",
  collection: "notes-v1",
  recordId: "retained-lineage",
  incarnation,
  baseRevision: 1,
  marker,
};
const head = {
  collection: "notes-v1",
  recordId: "retained-lineage",
  incarnation,
  revision: 2,
  cursor: 2,
  updatedAt: "2026-09-14T00:00:00.000Z",
  deleted: true,
  payload: null,
  marker,
};

describe("opt-in retained record contract", () => {
  it("reuses the existing strict marker schema while keeping product lineage distinct from incarnation", () => {
    expect(recordRetainedMarkerSchema.parse(marker)).toEqual(
      retainedLineageTombstoneSchema.parse(marker),
    );
    expect(recordCommandSchema.parse(command)).toEqual(command);
    expect(recordHeadSchema.parse(head)).toEqual(head);
    expect(marker.head.lineageId).not.toBe(incarnation);
  });
  it("allows markers only on erased heads with null content", () => {
    for (const value of [
      { ...head, deleted: false },
      { ...head, payload: {} },
      { ...head, marker: null },
    ])
      expect(recordHeadSchema.safeParse(value).success).toBe(false);
    const { marker: unused, ...ordinary } = head;
    expect(recordHeadSchema.parse(ordinary)).toEqual(ordinary);
    expect(unused).toEqual(marker);
  });
  it("rejects hidden content, consent, unknown fields and self ancestry", () => {
    for (const value of [
      { ...marker, secret: "hidden" },
      { ...marker, consent: {} },
      { ...marker, head: { ...marker.head, value: { state: "deleted", text: "hidden" } } },
      { ...marker, head: { ...marker.head, ancestorVersionIds: [marker.head.versionId] } },
    ])
      expect(recordRetainedMarkerSchema.safeParse(value).success).toBe(false);
  });
  it("requires retain identity, CAS and marker without changing ordinary erase", () => {
    for (const value of [
      { ...command, incarnation: undefined },
      { ...command, baseRevision: 0 },
      { ...command, marker: undefined },
      { ...command, operation: "erase" },
      { ...command, userId: "other" },
    ])
      expect(recordCommandSchema.safeParse(value).success).toBe(false);
  });
  it("reserves the last revision for retained erasure too", () => {
    expect(
      recordCommandSchema.safeParse({ ...command, baseRevision: Number.MAX_SAFE_INTEGER - 1 })
        .success,
    ).toBe(true);
    expect(
      recordCommandSchema.safeParse({ ...command, baseRevision: Number.MAX_SAFE_INTEGER }).success,
    ).toBe(false);
    expect(recordHeadSchema.safeParse({ ...head, revision: Number.MAX_SAFE_INTEGER }).success).toBe(
      true,
    );
  });
});
