// Fixed synthetic baseline only. A real product owns its active codec and lineage decisions.
// No deployment policy, environment override, HTTP adapter or user-supplied target registration.
import { createHash } from "node:crypto";
import {
  jsonPayloadSchema,
  retainedLineageTombstoneSchema,
} from "../../packages/api-contract/dist/index.js";
import { recordRetainedMarkerSchema } from "../../packages/api-contract/dist/recovery-records.js";

export const retainedRecordTarget = Object.freeze({
  collection: "notes-v1",
  recordId: "retained-lineage",
  subjectNamespace: "synthetic",
  payloadSchema: "synthetic-lineage-v1",
  payloadVersion: 1,
});
const activeEnvelope = retainedLineageTombstoneSchema.extend({
  head: retainedLineageTombstoneSchema.shape.head.extend({
    value: jsonPayloadSchema.refine(
      (value) =>
        value !== null &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        value.state === "active",
      { message: "Synthetic retained records require active content" },
    ),
  }),
  consent: jsonPayloadSchema,
});
export function retainedSlotKey(userId) {
  return createHash("sha256")
    .update(`${retainedRecordTarget.subjectNamespace}:${userId}`)
    .digest("hex");
}
const owns = (target) =>
  target.collection === retainedRecordTarget.collection &&
  target.recordId === retainedRecordTarget.recordId;
function policy(userId, envelope) {
  if (
    envelope.v !== retainedRecordTarget.payloadVersion ||
    envelope.head.schema !== retainedRecordTarget.payloadSchema ||
    envelope.accountSlotKey !== retainedSlotKey(userId)
  )
    throw new Error("Retained record policy rejected");
  if (envelope.head.ancestorVersionIds.includes(envelope.head.versionId))
    throw new Error("Retained version cannot be its own ancestor");
  return envelope;
}
export function verifyRetainedHead(userId, record) {
  if (!owns(record)) {
    if (record.marker !== undefined) throw new Error("Retained target not covered");
    return;
  }
  if (record.deleted) policy(userId, recordRetainedMarkerSchema.parse(record.marker));
  else policy(userId, activeEnvelope.parse(record.payload));
}
// Runs before receipt lookup too: callers cannot bypass target/account/version policy with an ID.
export function authorizeRetainedCommand(userId, command) {
  if (command.operation === "retain") {
    if (!owns(command)) throw new Error("Retained target not covered");
    policy(userId, recordRetainedMarkerSchema.parse(command.marker));
  } else if (owns(command)) {
    if (command.operation === "erase") throw new Error("Retained marker required for this target");
    policy(userId, activeEnvelope.parse(command.payload));
  }
}
// Runs only after incarnation/CAS have matched. Rejected transitions leave no effective intent.
export function validateRetainedTransition(db, userId, command, current) {
  if (!owns(command)) return;
  if (command.operation === "create") {
    const next = command.payload.head;
    if (next.ancestorVersionIds.length !== 0)
      throw new Error("Recreation requires a fresh product lineage");
    for (const row of db
      .prepare(
        "SELECT marker FROM record_changes WHERE user_id=? AND collection=? AND record_id=? AND deleted=1",
      )
      .all(userId, command.collection, command.recordId)) {
      const old = recordRetainedMarkerSchema.parse(JSON.parse(row.marker)).head;
      if (old.lineageId === next.lineageId)
        throw new Error("Retired product lineage cannot be reused");
    }
    return;
  }
  const before = activeEnvelope.parse(current.payload).head;
  const next = command.operation === "retain" ? command.marker.head : command.payload.head;
  if (
    next.lineageId !== before.lineageId ||
    next.versionId === before.versionId ||
    !next.ancestorVersionIds.includes(before.versionId)
  )
    throw new Error("Retained lineage transition rejected");
  for (const row of db
    .prepare(
      "SELECT payload FROM record_changes WHERE user_id=? AND collection=? AND record_id=? AND incarnation=? AND deleted=0",
    )
    .all(userId, command.collection, command.recordId, current.incarnation)) {
    if (activeEnvelope.parse(JSON.parse(row.payload)).head.versionId === next.versionId)
      throw new Error("Retained version cannot be reused");
  }
}
