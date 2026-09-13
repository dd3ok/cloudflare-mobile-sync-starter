import { retainedLineageTombstoneSchema } from "../../packages/api-contract/dist/index.js";
import { parseRecordErasure } from "./record-store.mjs";

const id = (value) => typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);

// Payload-free erasure instructions only. This is a new synthetic baseline, not a v1 migration.
export function erasureAction(value) {
  const action = typeof value === "string" ? JSON.parse(value) : value;
  if (action?.kind === "record-incarnation") return parseRecordErasure(action);
  const keys = Object.keys(action ?? {})
    .sort()
    .join(",");
  if (action?.kind === "account" && keys === "kind") return action;
  if (
    action?.kind === "request-detail" &&
    keys === "kind,purgeAfter" &&
    Number.isSafeInteger(action.purgeAfter) &&
    action.purgeAfter >= 0
  )
    return action;
  if (
    action?.kind === "record" &&
    keys === "collection,incarnation,kind,marker,recordId,revision" &&
    id(action.collection) &&
    id(action.recordId) &&
    id(action.incarnation) &&
    Number.isSafeInteger(action.revision) &&
    action.revision > 0 &&
    action.revision < Number.MAX_SAFE_INTEGER
  ) {
    if (action.marker !== null) action.marker = retainedLineageTombstoneSchema.parse(action.marker);
    return action;
  }
  throw new Error("Invalid erasure action");
}

export function applyRecordErasure(db, intent, action) {
  const identity = db
    .prepare(`SELECT incarnation FROM recovery_record_identity
    WHERE user_id=? AND collection=? AND record_id=?`)
    .get(intent.target, action.collection, action.recordId);
  const current = db
    .prepare(`SELECT * FROM sync_records
    WHERE user_id=? AND collection=? AND record_id=?`)
    .get(intent.target, action.collection, action.recordId);
  if (current && !identity) throw new Error("Record incarnation coverage missing");
  if (
    current &&
    identity.incarnation === action.incarnation &&
    current.revision <= action.revision
  ) {
    // A covered snapshot can predate the accepted erasure revision. Advance inside this
    // transaction so the trigger emits boundary+1, outside the payload-compaction range.
    db.prepare(
      `UPDATE sync_records SET revision=? WHERE user_id=? AND collection=? AND record_id=?`,
    ).run(action.revision, intent.target, action.collection, action.recordId);
    db.prepare(`INSERT INTO sync_mutations
      (user_id,mutation_id,collection,record_id,operation,base_revision,payload,created_at)
      VALUES (?,?,?,?,?,?,?,?)`).run(
      intent.target,
      intent.operation,
      action.collection,
      action.recordId,
      action.marker === null ? "delete" : "put",
      action.revision,
      action.marker === null ? null : JSON.stringify(action.marker),
      intent.accepted_at,
    );
  }
  // Revision is monotonic across tombstone/recreation in this local model. Preserve later data.
  db.prepare(
    `DELETE FROM sync_changes WHERE user_id=? AND collection=? AND record_id=? AND revision<=?`,
  ).run(intent.target, action.collection, action.recordId, action.revision);
  db.prepare(`UPDATE sync_mutations SET result_payload=NULL, result_deleted=1
    WHERE user_id=? AND collection=? AND record_id=? AND result_revision<=?`).run(
    intent.target,
    action.collection,
    action.recordId,
    action.revision,
  );
  const remaining = db
    .prepare(`SELECT
    (SELECT COUNT(*) FROM sync_changes WHERE user_id=? AND collection=? AND record_id=? AND revision<=?) +
    (SELECT COUNT(*) FROM sync_mutations WHERE user_id=? AND collection=? AND record_id=? AND result_revision<=? AND result_payload IS NOT NULL) AS n`)
    .get(
      intent.target,
      action.collection,
      action.recordId,
      action.revision,
      intent.target,
      action.collection,
      action.recordId,
      action.revision,
    ).n;
  const after = db
    .prepare(`SELECT revision,deleted,payload FROM sync_records
    WHERE user_id=? AND collection=? AND record_id=?`)
    .get(intent.target, action.collection, action.recordId);
  if (
    remaining ||
    (after &&
      identity?.incarnation === action.incarnation &&
      (after.revision <= action.revision ||
        (action.marker === null
          ? after.deleted !== 1
          : after.payload !== JSON.stringify(action.marker))))
  ) {
    throw new Error("Record erasure verification failed");
  }
}

export function applyRequestErasure(db, intent, action) {
  db.prepare("DELETE FROM request_case WHERE case_id=?").run(intent.target);
  db.prepare(
    "UPDATE request_evidence SET details_purged_at=COALESCE(details_purged_at,?) WHERE case_id=?",
  ).run(action.purgeAfter, intent.target);
  if (
    db.prepare("SELECT 1 FROM request_case WHERE case_id=?").get(intent.target) ||
    db
      .prepare("SELECT 1 FROM request_evidence WHERE case_id=? AND details_purged_at IS NULL")
      .get(intent.target)
  ) {
    throw new Error("Request detail erasure verification failed");
  }
}
