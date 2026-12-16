import {
  type MutationResult,
  type RecoveryContext,
  type RetainedTombstoneRequest,
  recoveryContextSchema,
  recoveryPullRequestSchema,
  recoveryPullResponseSchema,
  recoveryPushRequestSchema,
  recoveryPushResponseSchema,
  recoveryRetainedRequestSchema,
  recoveryRetainedResponseSchema,
  type SyncMutation,
  type SyncRecord,
} from "@cloudflare-mobile-sync/api-contract";
import {
  type CancellationSignal,
  type HttpTransport,
  InvalidServerResponseError,
  SyncCancelledError,
  type SyncOnceOptions,
  syncOnce,
} from "./index.js";

export class RecoveryRequiredError extends Error {
  constructor() {
    super("Recovery changed. Pending work is quarantined; fresh authentication is required.");
    this.name = "RecoveryRequiredError";
  }
}

export interface RecoveryView {
  context: RecoveryContext | null;
  pending: SyncMutation[];
  records: SyncRecord[];
  conflicts: { mutation: SyncMutation; result: MutationResult }[];
  cursor: number;
}

export interface RecoverySyncState extends RecoveryView {
  epoch: number;
  quarantine: RecoveryView[];
}

/** Host implementation must serialize durable transactions, including across app instances.
 * Commit state changes atomically, roll back on exceptions, and never await inside change.
 * Local-only product data belongs outside this state and is never accessed here.
 */
export interface RecoverySyncStore {
  transaction<T>(change: (state: RecoverySyncState) => T): Promise<T>;
}

export function createRecoverySyncState(): RecoverySyncState {
  return {
    context: null,
    pending: [],
    records: [],
    conflicts: [],
    cursor: 0,
    epoch: 0,
    quarantine: [],
  };
}

export function sameRecoveryContext(left: RecoveryContext, right: RecoveryContext): boolean {
  return (
    left.protocol === right.protocol &&
    left.instanceId === right.instanceId &&
    left.databaseLineage === right.databaseLineage &&
    left.accountGeneration === right.accountGeneration &&
    left.recoveryGeneration === right.recoveryGeneration
  );
}

function quarantine(state: RecoverySyncState): void {
  if (state.context || state.pending.length || state.records.length || state.conflicts.length) {
    state.quarantine.push(
      JSON.parse(
        JSON.stringify({
          context: state.context,
          pending: state.pending,
          records: state.records,
          conflicts: state.conflicts,
          cursor: state.cursor,
        }),
      ),
    );
  }
  state.context = null;
  state.pending = [];
  state.records = [];
  state.conflicts = [];
  state.cursor = 0;
  state.epoch++;
}

/** Call only after the host commits a freshly authenticated authoritative session.
 * This is not authentication. It never reattaches quarantined work to any account.
 */
export async function activateRecoveredSession(
  store: RecoverySyncStore,
  value: RecoveryContext,
): Promise<void> {
  const context = recoveryContextSchema.parse(value);
  await store.transaction((state) => {
    if (!state.context || !sameRecoveryContext(state.context, context)) quarantine(state);
    state.context = context;
    state.epoch++;
  });
}

/** Host logout/account transitions invalidate outstanding response application as well. */
export async function suspendRecoverySync(store: RecoverySyncStore): Promise<void> {
  await store.transaction(quarantine);
}

export interface RecoverySyncClient {
  context(signal?: CancellationSignal): Promise<unknown>;
  push(body: unknown, signal?: CancellationSignal): Promise<unknown>;
  pull(body: unknown, signal?: CancellationSignal): Promise<unknown>;
  retainTombstone(body: unknown, signal?: CancellationSignal): Promise<unknown>;
}

/** Explicit v2 transport; it cannot silently fall back to generation-less v1. */
export function createRecoverySyncClient(options: {
  transport: HttpTransport;
  authHeaders: () => Promise<Readonly<Record<string, string>>>;
}): RecoverySyncClient {
  async function send(path: string, body: unknown, signal?: CancellationSignal): Promise<unknown> {
    if (signal?.aborted) throw new SyncCancelledError();
    const headers = await options.authHeaders();
    if (signal?.aborted) throw new SyncCancelledError();
    const response = await options.transport.send({
      method: body === undefined ? "GET" : "POST",
      path,
      headers: { ...headers, Accept: "application/json", "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body }),
      ...(signal === undefined ? {} : { signal }),
    });
    if (signal?.aborted) throw new SyncCancelledError();
    if (
      response.status === 409 &&
      typeof response.body === "object" &&
      response.body !== null &&
      "code" in response.body &&
      response.body.code === "RECOVERY_REQUIRED"
    )
      throw new RecoveryRequiredError();
    if (response.status < 200 || response.status >= 300) {
      throw new InvalidServerResponseError(
        `Recovery endpoint rejected request (${response.status})`,
      );
    }
    return response.body;
  }
  return {
    context: (signal) => send("/v2/recovery/context", undefined, signal),
    push: async (body, signal) =>
      send("/v2/sync/push", recoveryPushRequestSchema.parse(body), signal),
    pull: async (body, signal) =>
      send("/v2/sync/pull", recoveryPullRequestSchema.parse(body), signal),
    retainTombstone: async (body, signal) =>
      send("/v2/sync/retained-tombstone", recoveryRetainedRequestSchema.parse(body), signal),
  };
}

interface Lease {
  context: RecoveryContext;
  epoch: number;
}

async function acquire(
  client: RecoverySyncClient,
  store: RecoverySyncStore,
  signal?: CancellationSignal,
): Promise<Lease> {
  if (signal?.aborted) throw new SyncCancelledError();
  // Read metadata only; a handshake crossing a newer host session may not fence that session.
  const startedEpoch = await store.transaction((state) => state.epoch);
  // Establish the server generation BEFORE reading even one pending mutation.
  let context: RecoveryContext;
  try {
    context = recoveryContextSchema.parse(await client.context(signal));
  } catch (error) {
    if (error instanceof RecoveryRequiredError) {
      await store.transaction((state) => {
        if (state.epoch === startedEpoch) quarantine(state);
      });
    }
    throw error;
  }
  if (signal?.aborted) throw new SyncCancelledError();
  const lease = await store.transaction((state) => {
    if (state.epoch !== startedEpoch) return null;
    if (!state.context || !sameRecoveryContext(state.context, context)) {
      quarantine(state);
      return null; // Commit quarantine before raising the public error.
    }
    return { context, epoch: state.epoch };
  });
  if (!lease) throw new RecoveryRequiredError();
  return lease;
}

function current(state: RecoverySyncState, lease: Lease): boolean {
  return (
    state.epoch === lease.epoch &&
    state.context !== null &&
    sameRecoveryContext(state.context, lease.context)
  );
}

async function access<T>(
  store: RecoverySyncStore,
  lease: Lease,
  signal: CancellationSignal | undefined,
  change: (state: RecoverySyncState) => T,
): Promise<T> {
  if (signal?.aborted) throw new SyncCancelledError();
  return store.transaction((state) => {
    if (signal?.aborted) throw new SyncCancelledError();
    if (!current(state, lease)) throw new RecoveryRequiredError();
    return change(state);
  });
}

async function handleFailure(
  store: RecoverySyncStore,
  lease: Lease,
  error: unknown,
): Promise<never> {
  if (error instanceof RecoveryRequiredError) {
    await store.transaction((state) => {
      if (current(state, lease)) quarantine(state);
    });
  }
  throw error;
}

function verifyContext(actual: RecoveryContext, lease: Lease): void {
  if (!sameRecoveryContext(actual, lease.context)) throw new RecoveryRequiredError();
}

function mergeRecord(state: RecoverySyncState, record: SyncRecord): void {
  const index = state.records.findIndex(
    (item) => item.collection === record.collection && item.recordId === record.recordId,
  );
  const prior = state.records[index];
  if (prior && prior.revision > record.revision) return;
  if (index < 0) state.records.push(record);
  else state.records[index] = record;
}

export async function syncOnceWithRecovery(
  client: RecoverySyncClient,
  store: RecoverySyncStore,
  options: SyncOnceOptions = {},
) {
  const lease = await acquire(client, store, options.signal);
  try {
    return await syncOnce(
      {
        async push(request, signal) {
          await access(store, lease, signal, () => undefined);
          const result = recoveryPushResponseSchema.parse(
            await client.push({ context: lease.context, request }, signal),
          );
          verifyContext(result.context, lease);
          const ids = new Set(result.response.results.map((item) => item.mutationId));
          if (
            ids.size !== request.mutations.length ||
            result.response.results.length !== ids.size ||
            request.mutations.some((item) => !ids.has(item.mutationId))
          )
            throw new InvalidServerResponseError("Recovery push result IDs do not match request");
          for (const item of result.response.results) {
            const mutation = request.mutations.find(
              (candidate) => candidate.mutationId === item.mutationId,
            );
            const record = item.status === "accepted" ? item.record : item.current;
            if (
              record &&
              (record.collection !== mutation?.collection || record.recordId !== mutation.recordId)
            ) {
              throw new InvalidServerResponseError("Recovery push record does not match request");
            }
          }
          return result.response;
        },
        async pull(request, signal) {
          await access(store, lease, signal, () => undefined);
          const result = recoveryPullResponseSchema.parse(
            await client.pull({ context: lease.context, request }, signal),
          );
          verifyContext(result.context, lease);
          return result.response;
        },
      },
      {
        getPendingMutations: (limit) =>
          access(store, lease, options.signal, (state) =>
            JSON.parse(JSON.stringify(state.pending.slice(0, limit))),
          ),
        getPullCursor: () => access(store, lease, options.signal, (state) => state.cursor),
        applyPushResults: (results) =>
          access(store, lease, options.signal, (state) => {
            for (const result of results) {
              const index = state.pending.findIndex(
                (item) => item.mutationId === result.mutationId,
              );
              const mutation = state.pending[index];
              if (!mutation) continue;
              state.pending.splice(index, 1);
              if (result.status === "conflict") state.conflicts.push({ mutation, result });
              const record = result.status === "accepted" ? result.record : result.current;
              if (record) mergeRecord(state, record);
            }
          }),
        applyPulledChanges: (records, cursor) =>
          access(store, lease, options.signal, (state) => {
            for (const record of records) mergeRecord(state, record);
            state.cursor = Math.max(state.cursor, cursor);
          }),
      },
      options,
    );
  } catch (error) {
    return handleFailure(store, lease, error);
  }
}

export async function retainTombstoneWithRecovery(
  client: RecoverySyncClient,
  store: RecoverySyncStore,
  request: RetainedTombstoneRequest,
  signal?: CancellationSignal,
) {
  const lease = await acquire(client, store, signal);
  try {
    await access(store, lease, signal, () => undefined);
    const result = recoveryRetainedResponseSchema.parse(
      await client.retainTombstone(
        recoveryRetainedRequestSchema.parse({ context: lease.context, request }),
        signal,
      ),
    );
    verifyContext(result.context, lease);
    const record =
      result.response.status === "accepted" ? result.response.record : result.response.current;
    if (
      result.response.operationId !== request.operationId ||
      (record && (record.collection !== request.collection || record.recordId !== request.recordId))
    ) {
      throw new InvalidServerResponseError("Recovery retained result does not match request");
    }
    await access(store, lease, signal, (state) => {
      if (record) mergeRecord(state, record);
    });
    return result.response;
  } catch (error) {
    return handleFailure(store, lease, error);
  }
}
