import { randomUUID } from "node:crypto";
import { retainedRecordTarget, retainedSlotKey } from "./retained-record-policy.mjs";

export function retainedCreate(userId = "old") {
  return {
    operation: "create",
    operationId: randomUUID(),
    collection: retainedRecordTarget.collection,
    recordId: retainedRecordTarget.recordId,
    expectedErased: null,
    payload: {
      v: 1,
      accountSlotKey: retainedSlotKey(userId),
      head: {
        schema: retainedRecordTarget.payloadSchema,
        lineageId: randomUUID(),
        versionId: randomUUID(),
        ancestorVersionIds: [],
        writtenAt: new Date().toISOString(),
        value: { state: "active", text: "synthetic private content" },
      },
      consent: { text: "synthetic private consent" },
    },
  };
}
export function retainedUpdate(head) {
  const payload = structuredClone(head.payload);
  payload.head.ancestorVersionIds = [...payload.head.ancestorVersionIds, payload.head.versionId];
  payload.head.versionId = randomUUID();
  payload.head.value.text = "synthetic private edit";
  return {
    operation: "update",
    operationId: randomUUID(),
    collection: head.collection,
    recordId: head.recordId,
    incarnation: head.incarnation,
    baseRevision: head.revision,
    payload,
  };
}
export function retainedErase(head, operationId = randomUUID()) {
  const marker = structuredClone(head.payload);
  marker.head.ancestorVersionIds = [...marker.head.ancestorVersionIds, marker.head.versionId];
  marker.head.versionId = randomUUID();
  marker.head.writtenAt = new Date().toISOString();
  marker.head.value = { state: "deleted" };
  marker.consent = null;
  return {
    operation: "retain",
    operationId,
    collection: head.collection,
    recordId: head.recordId,
    incarnation: head.incarnation,
    baseRevision: head.revision,
    marker,
  };
}
export function retainedRecreate(marker, userId = "old") {
  const payload = structuredClone(marker.marker);
  payload.head.ancestorVersionIds = [
    ...payload.head.ancestorVersionIds,
    payload.head.versionId,
  ].slice(-64);
  payload.head.versionId = randomUUID();
  payload.head.writtenAt = new Date().toISOString();
  payload.head.value = { state: "active", text: "synthetic private recreation" };
  payload.accountSlotKey = retainedSlotKey(userId);
  payload.consent = { text: "synthetic new confirmation" };
  return {
    ...retainedCreate(userId),
    expectedErased: { incarnation: marker.incarnation, revision: marker.revision },
    payload,
  };
}
