/// <reference types="node" />
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  type RecoveryContext,
  recoveryPushRequestSchema,
  type SyncMutation,
  type SyncRecord,
} from "@cloudflare-mobile-sync/api-contract";
import { afterEach, expect, it } from "vitest";
import {
  activateRecoveredSession,
  createRecoverySyncClient,
  createRecoverySyncState,
  RecoveryRequiredError,
  type RecoverySyncClient,
  type RecoverySyncState,
  type RecoverySyncStore,
  retainTombstoneWithRecovery,
  suspendRecoverySync,
  syncOnceWithRecovery,
} from "./recovery";

const root = fileURLToPath(
  new URL(`../../../.work/recovery-lab-client-${randomUUID()}/`, import.meta.url),
);
mkdirSync(root, { recursive: true });
const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

// Concrete durable host adapter for these tests. Local-only work lives in another table.
function openStore(path = join(root, `${randomUUID()}.sqlite`)) {
  const db = new DatabaseSync(path);
  databases.push(db);
  db.exec(
    "CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE IF NOT EXISTS local_only (value TEXT NOT NULL)",
  );
  db.prepare("INSERT OR IGNORE INTO state VALUES (1, ?)").run(
    JSON.stringify(createRecoverySyncState()),
  );
  const store: RecoverySyncStore = {
    async transaction(change) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const row = db.prepare("SELECT value FROM state WHERE id=1").get();
        const state: RecoverySyncState = JSON.parse(String(row?.value));
        const result = change(state);
        db.prepare("UPDATE state SET value=? WHERE id=1").run(JSON.stringify(state));
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
  return { db, store, path, read: () => store.transaction((state) => structuredClone(state)) };
}

const context: RecoveryContext = {
  protocol: "recovery-v2",
  instanceId: "synthetic",
  databaseLineage: "app-1",
  accountGeneration: "user-old",
  recoveryGeneration: randomUUID(),
};
const mutation: SyncMutation = {
  mutationId: "offline-1",
  collection: "notes-v1",
  recordId: "note-1",
  operation: "put",
  baseRevision: 0,
  payload: { text: "keep this offline work" },
};
const record: SyncRecord = {
  collection: "notes-v1",
  recordId: "note-1",
  revision: 1,
  cursor: 1,
  deleted: false,
  payload: { text: "server value" },
  updatedAt: "2026-09-12T00:00:00.000Z",
};

function clientFor(active: RecoveryContext = context): RecoverySyncClient {
  return {
    async context() {
      return active;
    },
    async push(body) {
      const parsed = recoveryPushRequestSchema.parse(body);
      return {
        context: active,
        response: {
          results: parsed.request.mutations.map((item) => ({
            mutationId: item.mutationId,
            status: "accepted",
            replayed: false,
            record,
          })),
        },
      };
    },
    async pull() {
      return { context: active, response: { changes: [record], nextCursor: 1, hasMore: false } };
    },
    async retainTombstone() {
      throw new Error("Not used in this fixture");
    },
  };
}

async function fixture() {
  const local = openStore();
  await activateRecoveredSession(local.store, context);
  await local.store.transaction((state) => {
    state.pending.push(mutation);
  });
  local.db.prepare("INSERT INTO local_only VALUES (?)").run("private unsynced draft");
  return local;
}

it("checks context before accessing pending work and persists results across reopening", async () => {
  const local = await fixture();
  let handshake = false;
  const client = clientFor();
  client.context = async () => {
    handshake = true;
    return context;
  };
  const guarded: RecoverySyncStore = {
    transaction: (change) => {
      return local.store.transaction((state) =>
        change(
          new Proxy(state, {
            get(target, key, receiver) {
              if (key === "pending") expect(handshake).toBe(true);
              return Reflect.get(target, key, receiver);
            },
          }),
        ),
      );
    },
  };
  expect(await syncOnceWithRecovery(client, guarded)).toMatchObject({
    pushed: 1,
    accepted: 1,
    pulled: 1,
  });
  expect(await openStore(local.path).read()).toMatchObject({
    pending: [],
    cursor: 1,
    records: [record],
  });
});

it.each(["recoveryGeneration", "accountGeneration", "instanceId", "databaseLineage"] as const)(
  "quarantines a changed %s before uploading and preserves local-only work",
  async (key) => {
    const local = await fixture();
    await local.store.transaction((state) => {
      state.records.push(record);
      state.cursor = 99;
    });
    const changed = { ...context, [key]: randomUUID() };
    const client = clientFor(changed);
    let uploads = 0;
    client.push = async () => {
      uploads++;
      throw new Error("must not upload");
    };
    await expect(syncOnceWithRecovery(client, local.store)).rejects.toBeInstanceOf(
      RecoveryRequiredError,
    );
    expect(uploads).toBe(0);
    const persisted = await openStore(local.path).read();
    expect(persisted).toMatchObject({ context: null, pending: [], records: [], cursor: 0 });
    expect(persisted.quarantine[0]).toMatchObject({
      context,
      pending: [mutation],
      records: [record],
      cursor: 99,
    });
    expect(local.db.prepare("SELECT value FROM local_only").get()?.value).toBe(
      "private unsynced draft",
    );
    await activateRecoveredSession(local.store, changed);
    expect(await local.read()).toMatchObject({
      context: changed,
      pending: [],
      records: [],
      cursor: 0,
    });
    expect((await local.read()).quarantine).toEqual(persisted.quarantine);
  },
);

it("does not bind a fresh handshake automatically or restore quarantined uploads", async () => {
  const local = openStore();
  await local.store.transaction((state) => {
    state.pending.push(mutation);
  });
  await expect(syncOnceWithRecovery(clientFor(), local.store)).rejects.toBeInstanceOf(
    RecoveryRequiredError,
  );
  await activateRecoveredSession(local.store, context);
  expect((await local.read()).pending).toEqual([]);
  expect((await local.read()).quarantine[0]?.pending).toEqual([mutation]);
});

it("rejects a stale push response after another session activation without damaging the new view", async () => {
  const local = await fixture();
  const changed = { ...context, recoveryGeneration: randomUUID() };
  const client = clientFor();
  const push = client.push;
  client.push = async (body) => {
    await activateRecoveredSession(local.store, changed);
    return push(body);
  };
  await expect(syncOnceWithRecovery(client, local.store)).rejects.toBeInstanceOf(
    RecoveryRequiredError,
  );
  expect(await local.read()).toMatchObject({
    context: changed,
    pending: [],
    records: [],
    cursor: 0,
  });
  expect((await local.read()).quarantine[0]?.pending).toEqual([mutation]);
});

it("fences a pull response that crosses logout and preserves offline work", async () => {
  const local = await fixture();
  const client = clientFor();
  client.pull = async () => {
    await suspendRecoverySync(local.store);
    return { context, response: { changes: [record], nextCursor: 1, hasMore: false } };
  };
  await expect(syncOnceWithRecovery(client, local.store)).rejects.toBeInstanceOf(
    RecoveryRequiredError,
  );
  expect(await local.read()).toMatchObject({ context: null, records: [], cursor: 0 });
  expect((await local.read()).quarantine[0]?.records).toEqual([record]);
});

it("quarantines when the server rejects a generation at the effect boundary", async () => {
  const local = await fixture();
  const client = clientFor();
  client.push = async () => {
    throw new RecoveryRequiredError();
  };
  await expect(syncOnceWithRecovery(client, local.store)).rejects.toBeInstanceOf(
    RecoveryRequiredError,
  );
  expect((await openStore(local.path).read()).quarantine[0]?.pending).toEqual([mutation]);
});

it("keeps pending work after malformed, missing or duplicated push receipts", async () => {
  for (const results of [
    [],
    [{ mutationId: "another", status: "accepted", replayed: false, record }],
    Array.from({ length: 2 }, () => ({
      mutationId: mutation.mutationId,
      status: "accepted",
      replayed: false,
      record,
    })),
  ]) {
    const local = await fixture();
    const client = clientFor();
    client.push = async () => ({ context, response: { results } });
    await expect(syncOnceWithRecovery(client, local.store)).rejects.toThrow();
    expect((await local.read()).pending).toEqual([mutation]);
  }
});

it("preserves rejected local mutations as conflicts instead of dropping them", async () => {
  const local = await fixture();
  const client = clientFor();
  client.push = async () => ({
    context,
    response: {
      results: [
        { mutationId: mutation.mutationId, status: "conflict", replayed: false, current: record },
      ],
    },
  });
  expect(await syncOnceWithRecovery(client, local.store)).toMatchObject({ conflicts: 1 });
  expect((await local.read()).conflicts[0]?.mutation).toEqual(mutation);
});

it("rejects v1 context responses without consuming pending uploads", async () => {
  const client = clientFor();
  client.context = async () => ({ version: "v1" });
  const local = await fixture();
  await expect(syncOnceWithRecovery(client, local.store)).rejects.toThrow();
  expect((await local.read()).pending).toEqual([mutation]);
});

const retained = {
  operationId: "retain-1",
  collection: "notes-v1",
  recordId: "note-1",
  baseRevision: 1,
  tombstone: {
    v: 1,
    accountSlotKey: "a".repeat(64),
    head: {
      schema: "synthetic-lineage",
      lineageId: randomUUID(),
      versionId: randomUUID(),
      ancestorVersionIds: [],
      writtenAt: "2026-09-12T00:00:00.000Z",
      value: { state: "deleted" as const },
    },
    consent: null,
  },
};

it("validates and applies retained-marker responses in the captured generation", async () => {
  const local = await fixture();
  const client = clientFor();
  const marker = { ...record, revision: 2, cursor: 2, payload: retained.tombstone };
  client.retainTombstone = async () => ({
    context,
    response: {
      operationId: retained.operationId,
      status: "accepted",
      replayed: false,
      record: marker,
      receipt: { operationId: retained.operationId, completedAt: "2026-09-12T00:00:00.000Z" },
    },
  });
  await expect(retainTombstoneWithRecovery(client, local.store, retained)).resolves.toMatchObject({
    status: "accepted",
  });
  expect((await local.read()).records).toEqual([marker]);
});

it("rejects retained-marker results after a new session or with mismatched operation IDs", async () => {
  for (const changedSession of [true, false]) {
    const local = await fixture();
    const client = clientFor();
    client.retainTombstone = async () => {
      if (changedSession)
        await activateRecoveredSession(local.store, { ...context, accountGeneration: "new" });
      return {
        context,
        response: {
          operationId: changedSession ? retained.operationId : "wrong",
          status: "conflict",
          replayed: false,
          current: record,
        },
      };
    };
    await expect(retainTombstoneWithRecovery(client, local.store, retained)).rejects.toThrow();
    expect((await local.read()).records).toEqual([]);
  }
});

it("does not quarantine a newer session when an older handshake finally arrives", async () => {
  const local = await fixture();
  const newer = { ...context, accountGeneration: "replacement" };
  const client = clientFor();
  client.context = async () => {
    await activateRecoveredSession(local.store, newer);
    return context;
  };
  await expect(syncOnceWithRecovery(client, local.store)).rejects.toBeInstanceOf(
    RecoveryRequiredError,
  );
  expect((await local.read()).context).toEqual(newer);
  expect((await local.read()).quarantine).toHaveLength(1);
});

it("does not apply results after cancellation while transport is pending", async () => {
  const local = await fixture();
  const signal = { aborted: false };
  const client = clientFor();
  const push = client.push;
  client.push = async (body) => {
    signal.aborted = true;
    return push(body);
  };
  await expect(syncOnceWithRecovery(client, local.store, { signal })).rejects.toThrow("cancelled");
  expect((await local.read()).pending).toEqual([mutation]);
});

it("uses explicit v2 transport and never falls back on an unsupported server", async () => {
  const paths: string[] = [];
  const client = createRecoverySyncClient({
    authHeaders: async () => ({ Cookie: "synthetic-only" }),
    transport: {
      async send(request) {
        paths.push(request.path);
        return { status: 404, body: {} };
      },
    },
  });
  await expect(client.context()).rejects.toThrow("404");
  expect(paths).toEqual(["/v2/recovery/context"]);
});
