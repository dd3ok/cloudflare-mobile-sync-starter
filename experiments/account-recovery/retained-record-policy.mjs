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
  const next = command.operation === "retain" ? command.marker.head : command.payload.head;
  if (current === null) {
    if (next.ancestorVersionIds.length !== 0)
      throw new Error("Initial creation requires a fresh product lineage");
    return;
  }
  const before = current.deleted
    ? recordRetainedMarkerSchema.parse(current.marker).head
    : activeEnvelope.parse(current.payload).head;
  if (
    next.lineageId !== before.lineageId ||
    next.versionId === before.versionId ||
    !next.ancestorVersionIds.includes(before.versionId)
  )
    throw new Error("Retained lineage transition rejected");
  for (const row of db
    .prepare(
      "SELECT payload,marker FROM record_changes WHERE user_id=? AND collection=? AND record_id=?",
    )
    .all(userId, command.collection, command.recordId)) {
    const known =
      row.marker === null
        ? activeEnvelope.parse(JSON.parse(row.payload)).head
        : recordRetainedMarkerSchema.parse(JSON.parse(row.marker)).head;
    // Content was scrubbed at erasure. Check only versions still evidenced by heads/ancestry;
    // do not invent an unlimited historical version registry or extend the bounded ancestry.
    if (known.versionId === next.versionId || known.ancestorVersionIds.includes(next.versionId))
      throw new Error("Retained version cannot be reused");
  }
}
