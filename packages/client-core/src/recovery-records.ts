import { LIMITS, mutationIdSchema } from "@cloudflare-mobile-sync/api-contract";
import {
  type RecordApplyRequest,
  type RecordCommand,
  type RecordHead,
  type RecordPullRequest,
  type RecordRecoveryContext,
  type RecordResult,
  recordApplyResponseSchema,
  recordCommandSchema,
  recordHeadSchema,
  recordIncarnationSchema,
  recordPullResponseSchema,
  recordRecoveryContextSchema,
  recordResultSchema,
} from "@cloudflare-mobile-sync/api-contract/recovery-records";
import {
  type CancellationSignal,
  InvalidServerResponseError,
  SyncCancelledError,
} from "./index.js";
import { RecoveryRequiredError } from "./recovery.js";

export interface RecordSyncClient {
  context(signal?: CancellationSignal): Promise<unknown>;
  apply(request: RecordApplyRequest, signal?: CancellationSignal): Promise<unknown>;
  pull(request: RecordPullRequest, signal?: CancellationSignal): Promise<unknown>;
}
export interface QueuedRecordCommand {
  command: RecordCommand;
  attempted: boolean;
}
interface RecordIdentity {
  collection: "notes-v1";
  recordId: string;
  incarnation: string;
}
interface Watermark extends RecordIdentity {
  revision: number;
  cursor: number;
}
export interface RecordSyncView {
  context: RecordRecoveryContext | null;
  cursor: number;
  records: RecordHead[];
  pending: QueuedRecordCommand[];
  conflicts: { command: RecordCommand; result: RecordResult }[];
  retired: RecordIdentity[];
  watermarks: Watermark[];
}
export interface RecordSyncState extends RecordSyncView {
  format: "record-sync-1";
  epoch: number;
  usedOperationIds: string[];
  quarantine: RecordSyncView[];
  legacyArchive: string | null;
}
/** Host transactions serialize across app instances, persist atomically and roll back on error.
 * Parse persisted state on load and before commit with parseRecordSyncState; reject unknown
 * versions without rewriting them. Callbacks are synchronous. Use the helpers to change sync
 * state; local drafts live separately. Do not retain references to transaction state/results.
 */
export interface RecordSyncStore {
  transaction<T>(change: (state: RecordSyncState) => T): Promise<T>;
}
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const emptyView = (): RecordSyncView => ({
  context: null,
  cursor: 0,
  records: [],
  pending: [],
  conflicts: [],
  retired: [],
  watermarks: [],
});
const sameKey = (
  a: { collection: string; recordId: string },
  b: { collection: string; recordId: string },
) => a.collection === b.collection && a.recordId === b.recordId;
const sameContext = (a: RecordRecoveryContext, b: RecordRecoveryContext) =>
  a.protocol === b.protocol &&
  a.instanceId === b.instanceId &&
  a.databaseLineage === b.databaseLineage &&
  a.accountGeneration === b.accountGeneration &&
  a.recoveryGeneration === b.recoveryGeneration;
const safeCounter = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const uniqueKeys = (items: { collection: string; recordId: string }[]) =>
  new Set(items.map((item) => JSON.stringify([item.collection, item.recordId]))).size ===
  items.length;
function exactKeys(value: object, expected: string) {
  if (Object.keys(value).sort().join(",") !== expected)
    throw new Error("Invalid record state fields");
}
function incrementEpoch(state: RecordSyncState) {
  if (state.epoch >= Number.MAX_SAFE_INTEGER) throw new Error("Record state epoch exhausted");
  state.epoch++;
}

function validateLegacy(archive: string) {
  const value = JSON.parse(archive);
  if (
    !value ||
    Object.keys(value).sort().join(",") !==
      "conflicts,context,cursor,epoch,pending,quarantine,records" ||
    !safeCounter(value.epoch) ||
    !safeCounter(value.cursor) ||
    ![value.pending, value.records, value.conflicts, value.quarantine].every(Array.isArray) ||
    (value.context !== null && value.context?.protocol !== "recovery-v2")
  )
    throw new Error("Unsupported legacy record state");
}
/** Explicit optional import of a saved legacy recovery-v2 JSON document, archived byte-for-byte.
 * No legacy queue or identity becomes active. Do not pass a newer/unknown store format here.
 */
export function createRecordSyncState(legacyArchive: string | null = null): RecordSyncState {
  if (legacyArchive !== null) validateLegacy(legacyArchive);
  return {
    ...emptyView(),
    format: "record-sync-1",
    epoch: 0,
    usedOperationIds: [],
    quarantine: [],
    legacyArchive,
  };
}

/** Read persisted state without rewriting unknown versions. Host adapters call this before commit. */
export function parseRecordSyncState(value: unknown): RecordSyncState {
  if (
    !value ||
    typeof value !== "object" ||
    !("format" in value) ||
    value.format !== "record-sync-1"
  )
    throw new Error("Unsupported record state format");
  const candidate = value as RecordSyncState;
  if (
    Object.keys(candidate).sort().join(",") !==
      "conflicts,context,cursor,epoch,format,legacyArchive,pending,quarantine,records,retired,usedOperationIds,watermarks" ||
    !safeCounter(candidate.epoch) ||
    !Array.isArray(candidate.usedOperationIds) ||
    !Array.isArray(candidate.quarantine) ||
    (candidate.legacyArchive !== null && typeof candidate.legacyArchive !== "string")
  )
    throw new Error("Invalid record state");
  for (const id of candidate.usedOperationIds) mutationIdSchema.parse(id);
  if (new Set(candidate.usedOperationIds).size !== candidate.usedOperationIds.length)
    throw new Error("Duplicate operation history");
  if (candidate.legacyArchive !== null) validateLegacy(candidate.legacyArchive);
  for (const view of [candidate, ...candidate.quarantine]) {
    if (
      !view ||
      !safeCounter(view.cursor) ||
      ![view.records, view.pending, view.conflicts, view.retired, view.watermarks].every(
        Array.isArray,
      )
    )
      throw new Error("Invalid record view");
    if (view !== candidate)
      exactKeys(view, "conflicts,context,cursor,pending,records,retired,watermarks");
    if (view.context !== null) recordRecoveryContextSchema.parse(view.context);
    for (const record of view.records) recordHeadSchema.parse(record);
    for (const entry of view.pending) {
      exactKeys(entry, "attempted,command");
      recordCommandSchema.parse(entry.command);
      if (typeof entry.attempted !== "boolean") throw new Error("Invalid queued command");
    }
    for (const conflict of view.conflicts) {
      exactKeys(conflict, "command,result");
      recordCommandSchema.parse(conflict.command);
      recordResultSchema.parse(conflict.result);
      if (conflict.result.status !== "conflict") throw new Error("Invalid saved record conflict");
      validateResult(conflict.command, conflict.result);
    }
    for (const identity of view.retired) exactKeys(identity, "collection,incarnation,recordId");
    for (const watermark of view.watermarks)
      exactKeys(watermark, "collection,cursor,incarnation,recordId,revision");
    for (const identity of [...view.retired, ...view.watermarks]) {
      recordIncarnationSchema.parse(identity.incarnation);
      // Reuse target syntax without assigning a new identity or coercing persisted fields.
      recordCommandSchema.parse({
        operation: "erase",
        operationId: "validation",
        collection: identity.collection,
        recordId: identity.recordId,
        incarnation: identity.incarnation,
        baseRevision: 1,
      });
    }
    for (const watermark of view.watermarks) {
      if (
        !safeCounter(watermark.cursor) ||
        !safeCounter(watermark.revision) ||
        watermark.cursor === 0 ||
        watermark.revision === 0
      )
        throw new Error("Invalid record watermark");
    }
    if (!uniqueKeys(view.records) || !uniqueKeys(view.watermarks))
      throw new Error("Duplicate record head");
  }
  if (
    new Set(candidate.pending.map((entry) => entry.command.operationId)).size !==
      candidate.pending.length ||
    new Set(
      candidate.pending.map((entry) =>
        JSON.stringify([entry.command.collection, entry.command.recordId]),
      ),
    ).size !== candidate.pending.length ||
    candidate.pending.some(
      (entry) => !candidate.usedOperationIds.includes(entry.command.operationId),
    )
  )
    throw new Error("Invalid active command queue");
  if (
    candidate.context === null &&
    (candidate.cursor !== 0 ||
      candidate.records.length ||
      candidate.pending.length ||
      candidate.conflicts.length ||
      candidate.retired.length ||
      candidate.watermarks.length)
  )
    throw new Error("Active record state requires a context");
  for (const record of candidate.records) {
    const watermark = candidate.watermarks.find((item) => sameKey(item, record));
    if (
      !watermark ||
      watermark.incarnation !== record.incarnation ||
      watermark.cursor !== record.cursor ||
      watermark.revision !== record.revision ||
      record.deleted !==
        candidate.retired.some(
          (item) => sameKey(item, record) && item.incarnation === record.incarnation,
        )
    )
      throw new Error("Inconsistent active record identity");
  }
  return clone(candidate);
}

function quarantineAll(state: RecordSyncState) {
  const { context, cursor, records, pending, conflicts, retired, watermarks } = state;
  if (context || records.length || pending.length || conflicts.length)
    state.quarantine.push(
      clone({ context, cursor, records, pending, conflicts, retired, watermarks }),
    );
  Object.assign(state, emptyView());
  incrementEpoch(state);
}
/** Call only after the host has committed fresh authoritative authentication. */
export async function activateRecordSession(store: RecordSyncStore, value: unknown) {
  const context = recordRecoveryContextSchema.parse(value);
  await store.transaction((state) => {
    if (!state.context || !sameContext(state.context, context)) quarantineAll(state);
    else incrementEpoch(state);
    state.context = context;
  });
}
export async function suspendRecordSync(store: RecordSyncStore) {
  await store.transaction(quarantineAll);
}

/** Enqueue an immutable operation; further edits to an in-flight key remain in host-owned drafts. */
export async function enqueueRecordCommand(store: RecordSyncStore, value: unknown) {
  const command = clone(recordCommandSchema.parse(value));
  await store.transaction((state) => {
    if (!state.context) throw new RecoveryRequiredError();
    if (state.usedOperationIds.includes(command.operationId))
      throw new Error("Record operation ID already used");
    if (state.pending.some((entry) => sameKey(entry.command, command)))
      throw new Error("Record already has pending work");
    const current = state.records.find((record) => sameKey(record, command));
    if (command.operation === "create") {
      const expected = command.expectedErased;
      if (
        expected === null
          ? Boolean(current)
          : !current?.deleted ||
            expected.incarnation !== current.incarnation ||
            expected.revision !== current.revision
      )
        throw new Error("Record creation precondition does not match local head");
    } else if (
      !current ||
      current.deleted ||
      current.incarnation !== command.incarnation ||
      current.revision !== command.baseRevision
    )
      throw new Error("Record edit precondition does not match local head");
    state.usedOperationIds.push(command.operationId);
    state.pending.push({ command, attempted: false });
  });
}

function archiveCommand(state: RecordSyncState, entry: QueuedRecordCommand) {
  state.quarantine.push({ ...emptyView(), context: clone(state.context), pending: [clone(entry)] });
}
function retire(state: RecordSyncState, identity: RecordIdentity) {
  if (
    !state.retired.some(
      (item) => sameKey(item, identity) && item.incarnation === identity.incarnation,
    )
  )
    state.retired.push({
      collection: identity.collection,
      recordId: identity.recordId,
      incarnation: identity.incarnation,
    });
  const records = state.records.filter(
    (item) => sameKey(item, identity) && item.incarnation === identity.incarnation && !item.deleted,
  );
  const pending = state.pending.filter(
    (entry) =>
      entry.command.operation !== "create" &&
      sameKey(entry.command, identity) &&
      entry.command.incarnation === identity.incarnation,
  );
  const conflicts = state.conflicts.filter(
    (entry) =>
      entry.command.operation !== "create" &&
      sameKey(entry.command, identity) &&
      entry.command.incarnation === identity.incarnation,
  );
  if (records.length || pending.length || conflicts.length)
    state.quarantine.push({
      ...emptyView(),
      context: clone(state.context),
      records: clone(records),
      pending: clone(pending),
      conflicts: clone(conflicts),
    });
  state.records = state.records.filter((item) => !records.includes(item));
  state.pending = state.pending.filter((entry) => !pending.includes(entry));
  state.conflicts = state.conflicts.filter((entry) => !conflicts.includes(entry));
}
function mergeHead(state: RecordSyncState, record: RecordHead) {
  const cached = state.records.find((item) => sameKey(item, record));
  if (cached?.cursor === record.cursor && canonical(cached) !== canonical(record))
    throw new InvalidServerResponseError("Record snapshot changed at the same cursor");
  if (record.deleted) retire(state, record);
  if (
    !record.deleted &&
    state.retired.some((item) => sameKey(item, record) && item.incarnation === record.incarnation)
  )
    return;
  const previous = state.watermarks.find((item) => sameKey(item, record));
  if (previous) {
    if (record.cursor < previous.cursor) return;
    if (record.cursor === previous.cursor) {
      if (record.incarnation !== previous.incarnation || record.revision !== previous.revision)
        throw new InvalidServerResponseError("Record cursor identity changed");
      return;
    }
    if (record.revision <= previous.revision)
      throw new InvalidServerResponseError("Record revision moved backwards");
    if (previous.incarnation !== record.incarnation) retire(state, previous);
  }
  state.records = state.records.filter((item) => !sameKey(item, record));
  state.records.push(clone(record));
  state.watermarks = state.watermarks.filter((item) => !sameKey(item, record));
  state.watermarks.push({
    collection: record.collection,
    recordId: record.recordId,
    incarnation: record.incarnation,
    revision: record.revision,
    cursor: record.cursor,
  });
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
      .join(",")}}`;
  return JSON.stringify(value);
}
function validateResult(command: RecordCommand, result: RecordResult) {
  const reject = () => {
    throw new InvalidServerResponseError("Record result does not match command");
  };
  if (result.operationId !== command.operationId) reject();
  if (result.status === "accepted") {
    const record = result.record;
    if (!sameKey(command, record)) reject();
    if (command.operation === "create") {
      if (
        record.deleted ||
        record.incarnation === command.expectedErased?.incarnation ||
        record.revision !== (command.expectedErased?.revision ?? 0) + 1
      )
        reject();
    } else if (
      record.incarnation !== command.incarnation ||
      record.revision !== command.baseRevision + 1 ||
      record.deleted !== (command.operation === "erase" || command.operation === "retain")
    )
      reject();
    if (
      (command.operation === "create" || command.operation === "update") &&
      canonical(record.payload) !== canonical(command.payload)
    )
      reject();
    if (
      command.operation === "retain" &&
      (!record.deleted || canonical(record.marker) !== canonical(command.marker))
    )
      reject();
    if (command.operation === "erase" && record.deleted && record.marker !== undefined) reject();
  } else if (result.status === "conflict") {
    if (
      result.current &&
      (command.operation === "create" ||
        !sameKey(command, result.current) ||
        result.current.incarnation !== command.incarnation ||
        result.current.revision === command.baseRevision)
    )
      reject();
  } else {
    if (
      !sameKey(command, result) ||
      (command.operation !== "create" && result.incarnation !== command.incarnation)
    )
      reject();
    if (
      result.status === "pending" &&
      command.operation !== "erase" &&
      command.operation !== "retain"
    )
      reject();
    if (result.status === "incarnation_mismatch" && command.operation === "create") reject();
  }
}

/** One command attempt and one page per call; pending/unavailable work is never busy-retried.
 * The host schedules bounded retries/backoff and supplies an authenticated adapter for this port.
 */
export async function syncRecordOnce(
  client: RecordSyncClient,
  store: RecordSyncStore,
  options: { signal?: CancellationSignal } = {},
): Promise<{ outcome: RecordResult["status"] | null; hasMore: boolean }> {
  const signal = options.signal;
  const checkCancelled = () => {
    if (signal?.aborted) throw new SyncCancelledError();
  };
  checkCancelled();
  const epoch = await store.transaction((state) => state.epoch);
  let context: RecordRecoveryContext;
  try {
    context = recordRecoveryContextSchema.parse(await client.context(signal));
    checkCancelled();
    const matched = await store.transaction((state) => {
      if (state.epoch !== epoch) return false;
      if (!state.context || !sameContext(state.context, context)) {
        quarantineAll(state);
        return false;
      }
      return true;
    });
    if (!matched) throw new RecoveryRequiredError();
    const access = <T>(change: (state: RecordSyncState) => T) =>
      store.transaction((state) => {
        checkCancelled();
        if (state.epoch !== epoch || !state.context || !sameContext(state.context, context))
          throw new RecoveryRequiredError();
        return change(state);
      });
    const entry = await access((state) => {
      const queued = state.pending[0];
      if (!queued) return null;
      queued.attempted = true; // Persist before dispatch, including if its response is lost.
      return clone(queued);
    });
    let outcome: RecordResult["status"] | null = null;
    if (entry) {
      const response = recordApplyResponseSchema.parse(
        await client.apply(clone({ context, command: entry.command }), signal),
      );
      checkCancelled();
      if (!sameContext(context, response.context)) throw new RecoveryRequiredError();
      validateResult(entry.command, response.result);
      const applied = await access((state) => {
        const index = state.pending.findIndex(
          (item) => item.command.operationId === entry.command.operationId,
        );
        const queued = state.pending[index];
        if (!queued) return false;
        if (canonical(queued.command) !== canonical(entry.command))
          throw new Error("Queued record command changed during dispatch");
        const result = response.result;
        if (result.status === "pending") return true;
        state.pending.splice(index, 1);
        if (result.status === "accepted") {
          // A concurrent pull can erase an in-flight create before its assigned identity arrives.
          // Preserve that command for review even though its former accepted head cannot return.
          if (
            !result.record.deleted &&
            state.retired.some(
              (item) =>
                sameKey(item, result.record) && item.incarnation === result.record.incarnation,
            )
          )
            archiveCommand(state, entry);
          mergeHead(state, result.record);
        } else if (result.status === "conflict") {
          state.conflicts.push({ command: clone(entry.command), result: clone(result) });
          if (result.current) mergeHead(state, result.current);
        } else {
          archiveCommand(state, entry);
          retire(state, result);
        }
        return true;
      });
      if (applied) outcome = response.result.status;
      if (outcome === "pending") return { outcome, hasMore: true };
    }
    const cursor = await access((state) => state.cursor);
    const query = { cursor, limit: LIMITS.pullDefault, collection: "notes-v1" as const };
    const response = recordPullResponseSchema.parse(
      await client.pull(clone({ context, query }), signal),
    );
    checkCancelled();
    if (!sameContext(context, response.context)) throw new RecoveryRequiredError();
    const page = response.response;
    if (
      page.changes.length > query.limit ||
      page.changes.some((head) => head.cursor <= cursor || head.collection !== query.collection) ||
      (page.changes.length === 0 && page.nextCursor !== cursor)
    )
      throw new InvalidServerResponseError("Record page does not match query");
    return await access((state) => {
      if (state.cursor <= cursor) {
        for (const record of page.changes) mergeHead(state, record);
        state.cursor = page.nextCursor;
      }
      return { outcome, hasMore: page.hasMore || state.pending.length > 0 };
    });
  } catch (error) {
    if (error instanceof RecoveryRequiredError)
      await store.transaction((state) => {
        if (state.epoch === epoch) quarantineAll(state);
      });
    throw error;
  }
}
