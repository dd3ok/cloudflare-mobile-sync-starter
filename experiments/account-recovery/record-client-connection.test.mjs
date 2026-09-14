import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import {
  InvalidServerResponseError,
  SyncCancelledError,
} from "../../packages/client-core/src/index.ts";
import {
  createRecoverySyncState,
  RecoveryRequiredError,
} from "../../packages/client-core/src/recovery.ts";
import {
  activateRecordSession,
  createRecordSyncState,
  enqueueRecordCommand,
  parseRecordSyncState,
  suspendRecordSync,
  syncRecordOnce,
} from "../../packages/client-core/src/recovery-records.ts";
import { fixtureScope, seedAccount, withDatabase } from "./fixtures.mjs";
import { createRecoveryLab, RecoveryLab } from "./recovery.mjs";
import {
  retainedCreate,
  retainedErase,
  retainedRecreate,
  retainedUpdate,
} from "./retained-fixtures.mjs";

const root = fileURLToPath(new URL(`../../.work/record-client-${randomUUID()}/`, import.meta.url));
mkdirSync(root, { recursive: true });
const closers = [];
afterEach(() => {
  for (const close of closers.splice(0).reverse()) close();
});
const create = (recordId = "note-1", payload = { text: "synthetic draft" }) => ({
  operation: "create",
  operationId: randomUUID(),
  collection: "notes-v1",
  recordId,
  expectedErased: null,
  payload,
});
const erase = (head) => ({
  operation: "erase",
  operationId: randomUUID(),
  collection: head.collection,
  recordId: head.recordId,
  incarnation: head.incarnation,
  baseRevision: head.revision,
});
const update = (head, payload = { text: "edited" }) => ({
  ...erase(head),
  operation: "update",
  payload,
});
function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
// Test-only authenticated port. Production HTTP/auth mapping is deliberately not installed.
function adapter(connection) {
  const call = async (method, request) => {
    try {
      return connection[method](request);
    } catch (error) {
      if (["Recovery fenced", "Session rejected"].includes(error.message))
        throw new RecoveryRequiredError();
      throw error;
    }
  };
  return {
    context: () => call("context"),
    apply: (request) => call("apply", request),
    pull: (request) => call("pull", request),
  };
}
function durable(path) {
  let db = new DatabaseSync(path);
  db.exec("CREATE TABLE state(value TEXT NOT NULL); CREATE TABLE local_only(value TEXT NOT NULL)");
  db.prepare("INSERT INTO state VALUES (?)").run(JSON.stringify(createRecordSyncState()));
  db.prepare("INSERT INTO local_only VALUES (?)").run("unsent offline draft");
  closers.push(() => db.close());
  return {
    async transaction(change) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const state = parseRecordSyncState(
          JSON.parse(db.prepare("SELECT value FROM state").get().value),
        );
        const result = change(state);
        db.prepare("UPDATE state SET value=?").run(JSON.stringify(parseRecordSyncState(state)));
        db.exec("COMMIT");
        return structuredClone(result);
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    read: () => JSON.parse(db.prepare("SELECT value FROM state").get().value),
    raw: () => db.prepare("SELECT value FROM state").get().value,
    replaceRaw: (value) => db.prepare("UPDATE state SET value=?").run(value),
    draft: () => db.prepare("SELECT value FROM local_only").get().value,
    reopen: () => {
      db.close();
      db = new DatabaseSync(path);
    },
  };
}
async function fixture(fault = () => {}) {
  const directory = join(root, randomUUID());
  createRecoveryLab(directory, fixtureScope).close();
  seedAccount(directory, "old");
  seedAccount(directory, "control");
  const lab = new RecoveryLab(directory, fixtureScope, fault);
  closers.push(() => lab.close());
  const connection = lab.connectRecords("session-old");
  const client = adapter(connection);
  const store = durable(join(directory, "client.sqlite"));
  await activateRecordSession(store, await client.context());
  const apply = (command) => connection.apply({ context: connection.context(), command }).result;
  const pull = () =>
    connection.pull({
      context: connection.context(),
      query: { collection: "notes-v1", cursor: 0, limit: 100 },
    }).response;
  const send = async (command) => {
    await enqueueRecordCommand(store, command);
    return syncRecordOnce(client, store);
  };
  return { directory, lab, connection, client, store, apply, pull, send };
}
const count = (directory) =>
  withDatabase(
    directory,
    "app.sqlite",
    (db) => db.prepare("SELECT COUNT(*) AS n FROM record_changes").get().n,
  );
function freshSession(directory) {
  withDatabase(directory, "app.sqlite", (db) => {
    const now = new Date().toISOString();
    db.prepare(
      "INSERT INTO session(id,token,userId,expiresAt,createdAt,updatedAt) VALUES ('session-old','synthetic-new','old',?,?,?)",
    ).run(new Date(Date.now() + 3600000).toISOString(), now, now);
  });
}

it("persists create/update/erase/recreate, immutable IDs and server identities across reopening", async () => {
  const f = await fixture();
  const command = create();
  expect(await f.send(command)).toEqual({ outcome: "accepted", hasMore: false });
  const first = f.store.read().records[0];
  await f.send(update(first));
  f.store.reopen();
  expect(f.store.read().records[0]).toMatchObject({
    incarnation: first.incarnation,
    revision: 2,
    payload: { text: "edited" },
  });
  expect(await f.send(erase(f.store.read().records[0]))).toEqual({
    outcome: "erased",
    hasMore: false,
  });
  const marker = f.store.read().records[0];
  expect(marker).toMatchObject({
    incarnation: first.incarnation,
    deleted: true,
    revision: 3,
    payload: null,
  });
  expect(f.store.read().retired).toEqual([
    { collection: first.collection, recordId: first.recordId, incarnation: first.incarnation },
  ]);
  await f.send({
    ...create(),
    expectedErased: { incarnation: marker.incarnation, revision: marker.revision },
  });
  f.store.reopen();
  const current = f.store.read().records[0];
  expect(current.incarnation).not.toBe(first.incarnation);
  expect(current.revision).toBe(4);
  await expect(enqueueRecordCommand(f.store, command)).rejects.toThrow("already used");
  await expect(enqueueRecordCommand(f.store, update(first))).rejects.toThrow("precondition");
  expect(f.store.draft()).toBe("unsent offline draft");
});

it("retries the exact durable command after a committed response is lost, without uploading newer drafts", async () => {
  const f = await fixture();
  const command = create();
  const original = structuredClone(command);
  await enqueueRecordCommand(f.store, command);
  command.payload.text = "caller changed input";
  const broken = {
    ...f.client,
    apply: async (request) => {
      await f.client.apply(request);
      throw new Error("response lost");
    },
  };
  await expect(syncRecordOnce(broken, f.store)).rejects.toThrow("response lost");
  f.store.reopen();
  expect(f.store.read().pending).toEqual([{ command: original, attempted: true }]);
  await expect(enqueueRecordCommand(f.store, create())).rejects.toThrow("pending work");
  let replayed;
  await syncRecordOnce(
    {
      ...f.client,
      apply: async (request) => {
        expect(request.command).toEqual(original);
        const response = await f.client.apply(request);
        replayed = response.result.replayed;
        return response;
      },
    },
    f.store,
  );
  expect(replayed).toBe(true);
  expect(count(f.directory)).toBe(1);
  expect(f.store.read().records[0].payload).toEqual(original.payload);
  expect(f.store.draft()).toBe("unsent offline draft");
});

it("quarantines old work before upload after actual snapshot restore and requires explicit fresh activation", async () => {
  const f = await fixture();
  await f.send(create("saved"));
  const snapshot = f.lab.snapshot();
  const offline = create("offline");
  await enqueueRecordCommand(f.store, offline);
  const old = f.store.read().context;
  f.lab.recoverSnapshot(snapshot);
  freshSession(f.directory);
  let sent = 0;
  await expect(
    syncRecordOnce(
      {
        ...f.client,
        apply: async (request) => {
          sent++;
          return f.client.apply(request);
        },
      },
      f.store,
    ),
  ).rejects.toBeInstanceOf(RecoveryRequiredError);
  f.store.reopen();
  expect(sent).toBe(0);
  expect(f.store.read()).toMatchObject({
    context: null,
    pending: [],
    cursor: 0,
    records: [],
    quarantine: [{ context: old, pending: [{ command: offline, attempted: false }] }],
  });
  expect(count(f.directory)).toBe(1);
  await activateRecordSession(f.store, await f.client.context());
  await f.send(create("fresh"));
  expect(
    f.store
      .read()
      .records.map((head) => head.recordId)
      .sort(),
  ).toEqual(["fresh", "saved"]);
  expect(f.store.read().quarantine).toHaveLength(1);
  expect(f.store.draft()).toBe("unsent offline draft");
});

it.each(["instanceId", "databaseLineage", "accountGeneration", "recoveryGeneration"])(
  "fences changed %s before reading/uploading pending work",
  async (key) => {
    const f = await fixture();
    await enqueueRecordCommand(f.store, create());
    const different = { ...(await f.client.context()), [key]: randomUUID() };
    let sent = 0;
    await expect(
      syncRecordOnce(
        {
          ...f.client,
          context: async () => different,
          apply: async () => {
            sent++;
          },
        },
        f.store,
      ),
    ).rejects.toBeInstanceOf(RecoveryRequiredError);
    expect(sent).toBe(0);
    expect(f.store.read().quarantine[0].pending[0].attempted).toBe(false);
    expect(count(f.directory)).toBe(0);
  },
);

it.each(["context", "apply", "pull"])(
  "a delayed %s cannot overwrite or quarantine a newer authenticated account",
  async (method) => {
    const f = await fixture();
    await enqueueRecordCommand(f.store, create());
    const arrived = deferred();
    const release = deferred();
    const delayed = {
      ...f.client,
      [method]: async (...args) => {
        const response = await f.client[method](...args);
        arrived.resolve();
        await release.promise;
        return response;
      },
    };
    const result = syncRecordOnce(delayed, f.store).then(
      () => null,
      (error) => error,
    );
    await arrived.promise;
    await suspendRecordSync(f.store);
    const other = adapter(f.lab.connectRecords("session-control"));
    await activateRecordSession(f.store, await other.context());
    await enqueueRecordCommand(f.store, create("other-account"));
    await syncRecordOnce(other, f.store);
    const before = f.store.raw();
    release.resolve();
    expect(await result).toBeInstanceOf(RecoveryRequiredError);
    expect(f.store.raw()).toBe(before);
    expect(f.store.read().records.map((head) => head.recordId)).toEqual(["other-account"]);
  },
);

it("fences a restoration between handshake and SQL effect without writing the old command", async () => {
  const f = await fixture();
  const snapshot = f.lab.snapshot();
  await enqueueRecordCommand(f.store, create());
  await expect(
    syncRecordOnce(
      {
        ...f.client,
        apply: async (request) => {
          f.lab.recoverSnapshot(snapshot);
          freshSession(f.directory);
          return f.client.apply(request);
        },
      },
      f.store,
    ),
  ).rejects.toBeInstanceOf(RecoveryRequiredError);
  expect(count(f.directory)).toBe(0);
  expect(f.store.read().quarantine[0].pending[0].attempted).toBe(true);
});

it("keeps an interrupted witnessed erase pending across reopen, with one attempt and no pull", async () => {
  let fail = false;
  const f = await fixture((boundary) => {
    if (fail && boundary === "beforeWitness") throw new Error("witness unavailable");
  });
  await f.send(create());
  const command = erase(f.store.read().records[0]);
  await enqueueRecordCommand(f.store, command);
  fail = true;
  let attempts = 0;
  let pulls = 0;
  const client = {
    ...f.client,
    apply: async (request) => {
      attempts++;
      return f.client.apply(request);
    },
    pull: async (request) => {
      pulls++;
      return f.client.pull(request);
    },
  };
  expect(await syncRecordOnce(client, f.store)).toEqual({ outcome: "pending", hasMore: true });
  f.store.reopen();
  expect(attempts).toBe(1);
  expect(pulls).toBe(0);
  expect(f.store.read().pending).toEqual([{ command, attempted: true }]);
  fail = false;
  expect(await syncRecordOnce(client, f.store)).toEqual({ outcome: "erased", hasMore: false });
  expect(f.store.read().records[0].deleted).toBe(true);
});

it("archives only obsolete incarnation work after another client erases and recreates the same key", async () => {
  const f = await fixture();
  await f.send(create());
  await f.send(create("unrelated"));
  const old = f.store.read().records.find((head) => head.recordId === "note-1");
  const edit = update(old);
  await enqueueRecordCommand(f.store, edit);
  f.apply(erase(old));
  const marker = f.pull().changes.find((head) => head.recordId === old.recordId);
  const newer = f.apply({
    ...create(),
    expectedErased: { incarnation: marker.incarnation, revision: marker.revision },
  }).record;
  expect(await syncRecordOnce(f.client, f.store)).toEqual({ outcome: "erased", hasMore: false });
  expect(f.store.read().context).not.toBeNull();
  expect(f.store.read().records.find((head) => head.recordId === old.recordId)).toEqual(newer);
  expect(f.store.read().records.some((head) => head.recordId === "unrelated")).toBe(true);
  expect(
    f.store
      .read()
      .quarantine.flatMap((view) => view.pending)
      .map((entry) => entry.command),
  ).toContainEqual(edit);
});

it("preserves same-incarnation CAS conflicts without resetting the account", async () => {
  const f = await fixture();
  await f.send(create());
  const old = f.store.read().records[0];
  const edit = update(old, { text: "local" });
  await enqueueRecordCommand(f.store, edit);
  const remote = f.apply(update(old, { text: "remote" })).record;
  expect(await syncRecordOnce(f.client, f.store)).toEqual({ outcome: "conflict", hasMore: false });
  expect(f.store.read().records).toEqual([remote]);
  expect(f.store.read().conflicts[0].command).toEqual(edit);
  expect(f.store.read().quarantine).toEqual([]);
  f.apply(erase(remote));
  await syncRecordOnce(f.client, f.store);
  expect(f.store.read().conflicts).toEqual([]);
  expect(
    f.store
      .read()
      .quarantine.flatMap((view) => view.conflicts)
      .map((entry) => entry.command),
  ).toContainEqual(edit);
});

it("ignores a delayed duplicate receipt after a concurrent retry and newer incarnation pull", async () => {
  const f = await fixture();
  const command = create();
  await enqueueRecordCommand(f.store, command);
  const arrived = deferred();
  const release = deferred();
  const first = syncRecordOnce(
    {
      ...f.client,
      apply: async (request) => {
        const response = await f.client.apply(request);
        arrived.resolve(response.result.record);
        await release.promise;
        return response;
      },
    },
    f.store,
  );
  const old = await arrived.promise;
  await syncRecordOnce(f.client, f.store);
  expect(count(f.directory)).toBe(1);
  f.apply(erase(old));
  const marker = f.pull().changes.at(-1);
  const newer = f.apply({
    ...create(),
    expectedErased: { incarnation: marker.incarnation, revision: marker.revision },
  }).record;
  await syncRecordOnce(f.client, f.store);
  release.resolve();
  await first;
  expect(f.store.read().records).toEqual([newer]);
  expect(f.store.read().pending).toEqual([]);
  expect(f.store.read().retired.map((item) => item.incarnation)).toContain(old.incarnation);
});

it("preserves an in-flight create for review when a concurrent pull retires its not-yet-known incarnation", async () => {
  const f = await fixture();
  const pulling = deferred();
  const releasePull = deferred();
  const idle = syncRecordOnce(
    {
      ...f.client,
      pull: async (request) => {
        pulling.resolve();
        await releasePull.promise;
        return f.client.pull(request);
      },
    },
    f.store,
  );
  await pulling.promise;
  const command = create();
  await enqueueRecordCommand(f.store, command);
  const applied = deferred();
  const releaseApply = deferred();
  const creating = syncRecordOnce(
    {
      ...f.client,
      apply: async (request) => {
        const response = await f.client.apply(request);
        applied.resolve(response.result.record);
        await releaseApply.promise;
        return response;
      },
    },
    f.store,
  );
  const head = await applied.promise;
  f.apply(erase(head));
  releasePull.resolve();
  await idle;
  expect(f.store.read().records[0].deleted).toBe(true);
  releaseApply.resolve();
  await creating;
  expect(f.store.read().pending).toEqual([]);
  expect(f.store.read().records[0].deleted).toBe(true);
  expect(
    f.store
      .read()
      .quarantine.flatMap((view) => view.pending)
      .map((entry) => entry.command),
  ).toContainEqual(command);
});

it("does not apply a delayed older pull after a newer pull has advanced the durable cursor", async () => {
  const f = await fixture();
  const old = f.apply(create()).record;
  const arrived = deferred();
  const release = deferred();
  const first = syncRecordOnce(
    {
      ...f.client,
      pull: async (request) => {
        const response = await f.client.pull(request);
        arrived.resolve();
        await release.promise;
        return response;
      },
    },
    f.store,
  );
  await arrived.promise;
  const newer = f.apply(update(old)).record;
  await syncRecordOnce(f.client, f.store);
  const before = f.store.raw();
  release.resolve();
  await first;
  expect(f.store.raw()).toBe(before);
  expect(f.store.read().records).toEqual([newer]);
});

it("uses a payload-free watermark when an erased acknowledgment arrives before an old pull", async () => {
  const f = await fixture();
  await f.send(create());
  const old = f.store.read().records[0];
  const ahead = f.apply(update(old)).record;
  const arrived = deferred();
  const release = deferred();
  const first = syncRecordOnce(
    {
      ...f.client,
      pull: async (request) => {
        const response = await f.client.pull(request);
        arrived.resolve();
        await release.promise;
        return response;
      },
    },
    f.store,
  );
  await arrived.promise;
  f.apply(erase(ahead));
  await enqueueRecordCommand(f.store, update(old));
  await expect(
    syncRecordOnce(
      {
        ...f.client,
        pull: async () => {
          throw new Error("offline");
        },
      },
      f.store,
    ),
  ).rejects.toThrow("offline");
  expect(f.store.read().records).toEqual([]);
  release.resolve();
  await first;
  expect(f.store.read().records).toEqual([]);
  await syncRecordOnce(f.client, f.store);
  expect(f.store.read().records[0].deleted).toBe(true);
});

it.each(["operationId", "recordId", "incarnation", "revision", "payload", "pending", "protocol"])(
  "rejects a mismatched %s response and preserves its immutable queue",
  async (field) => {
    const f = await fixture();
    await f.send(create());
    const old = f.store.read().records[0];
    const command = update(old);
    await enqueueRecordCommand(f.store, command);
    const corrupt = {
      ...f.client,
      apply: async (request) => {
        const response = await f.client.apply(request);
        if (field === "operationId") response.result.operationId = randomUUID();
        else if (field === "pending")
          response.result = {
            operationId: command.operationId,
            status: "pending",
            collection: command.collection,
            recordId: command.recordId,
            incarnation: command.incarnation,
          };
        else if (field === "protocol") response.context.protocol = "recovery-v2";
        else
          response.result.record[field] =
            field === "revision" ? 7 : field === "payload" ? { text: "wrong" } : randomUUID();
        return response;
      },
    };
    await expect(syncRecordOnce(corrupt, f.store)).rejects.toThrow();
    expect(f.store.read().pending).toEqual([{ command, attempted: true }]);
    expect(f.store.read().records).toEqual([old]);
    expect(f.store.read().quarantine).toEqual([]);
    await syncRecordOnce(f.client, f.store);
    expect(f.store.read().records[0].revision).toBe(2);
  },
);

it("checks correlated results against the original command even if the adapter mutates its request", async () => {
  const f = await fixture();
  const command = create();
  await enqueueRecordCommand(f.store, command);
  await expect(
    syncRecordOnce(
      {
        ...f.client,
        apply: async (request) => {
          request.command.payload = { text: "adapter mutation" };
          return f.client.apply(request);
        },
      },
      f.store,
    ),
  ).rejects.toBeInstanceOf(InvalidServerResponseError);
  expect(f.store.read().pending[0].command).toEqual(command);
});

it.each(["duplicate", "backwards", "empty-jump", "revision"])(
  "rolls back a malformed %s pull without partially applying the page",
  async (kind) => {
    const f = await fixture();
    const first = f.apply(create()).record;
    const second = f.apply(update(first)).record;
    const before = f.store.raw();
    const client = {
      ...f.client,
      pull: async (request) => {
        const response = await f.client.pull(request);
        if (kind === "duplicate") response.response.changes = [first, first];
        if (kind === "backwards") response.response.changes = [second, first];
        if (kind === "empty-jump")
          response.response = { changes: [], nextCursor: 10, hasMore: false };
        if (kind === "revision") response.response.changes[1].revision = 1;
        return response;
      },
    };
    await expect(syncRecordOnce(client, f.store)).rejects.toThrow();
    expect(f.store.raw()).toBe(before);
  },
);

it("rejects changed content at an already acknowledged cursor without undoing the valid acknowledgment", async () => {
  const f = await fixture();
  await enqueueRecordCommand(f.store, create());
  await expect(
    syncRecordOnce(
      {
        ...f.client,
        pull: async (request) => {
          const response = await f.client.pull(request);
          response.response.changes[0].payload = { text: "changed at same cursor" };
          return response;
        },
      },
      f.store,
    ),
  ).rejects.toBeInstanceOf(InvalidServerResponseError);
  expect(f.store.read().records[0].payload).toEqual({ text: "synthetic draft" });
  expect(f.store.read().pending).toEqual([]);
  expect(f.store.read().cursor).toBe(0);
  await syncRecordOnce(f.client, f.store);
  expect(f.store.read().cursor).toBe(1);
});

// This page-boundary fixture performs 53 real, independently durable server writes.
it("fetches at most one page and resumes after reopening without skipping compacted changes", async () => {
  const f = await fixture();
  for (let i = 0; i < 53; i++) f.apply(create(`note-${i}`));
  expect(await syncRecordOnce(f.client, f.store)).toEqual({ outcome: null, hasMore: true });
  expect(f.store.read().records).toHaveLength(50);
  f.store.reopen();
  expect(await syncRecordOnce(f.client, f.store)).toEqual({ outcome: null, hasMore: false });
  expect(f.store.read().records).toHaveLength(53);
  expect(f.store.read().cursor).toBe(53);
}, 15_000);

it("keeps the committed operation retryable if cancelled before local response application", async () => {
  const f = await fixture();
  const controller = new AbortController();
  const command = create();
  await enqueueRecordCommand(f.store, command);
  await expect(
    syncRecordOnce(
      {
        ...f.client,
        apply: async (request) => {
          const response = await f.client.apply(request);
          controller.abort();
          return response;
        },
      },
      f.store,
      { signal: controller.signal },
    ),
  ).rejects.toBeInstanceOf(SyncCancelledError);
  f.store.reopen();
  expect(f.store.read().pending).toEqual([{ command, attempted: true }]);
  await syncRecordOnce(f.client, f.store);
  expect(count(f.directory)).toBe(1);
});

it.each([
  "Unwitnessed recovery intent",
  "Record account or baseline coverage required",
  "Record erasure pending",
  "network unavailable",
])("preserves the account/queue on %s instead of treating it as logout", async (message) => {
  const f = await fixture();
  await enqueueRecordCommand(f.store, create());
  const before = f.store.raw();
  const broken = adapter({
    context() {
      throw new Error(message);
    },
  });
  await expect(syncRecordOnce(broken, f.store)).rejects.toThrow(message);
  expect(f.store.raw()).toBe(before);
});

it("quarantines work when the actual local session is revoked", async () => {
  const f = await fixture();
  await enqueueRecordCommand(f.store, create());
  withDatabase(f.directory, "app.sqlite", (db) =>
    db.prepare("DELETE FROM session WHERE id='session-old'").run(),
  );
  await expect(syncRecordOnce(f.client, f.store)).rejects.toBeInstanceOf(RecoveryRequiredError);
  expect(f.store.read().context).toBeNull();
  expect(f.store.read().quarantine[0].pending).toHaveLength(1);
});

it("archives explicitly imported legacy bytes without inferring identities or activating the queue", async () => {
  const legacy = createRecoverySyncState();
  legacy.pending.push({
    mutationId: "old",
    collection: "notes-v1",
    recordId: "old",
    operation: "put",
    baseRevision: 0,
    payload: {},
  });
  const raw = JSON.stringify(legacy, null, 2);
  const state = parseRecordSyncState(createRecordSyncState(raw));
  expect(state.legacyArchive).toBe(raw);
  expect(state.context).toBeNull();
  expect(state.pending).toEqual([]);
  expect(() => createRecordSyncState(JSON.stringify({ ...legacy, format: "future-2" }))).toThrow();
});

it.each(["record-sync-2", "recovery-v2", null])(
  "rejects persisted format %s before network or overwrite",
  async (format) => {
    const f = await fixture();
    const raw = JSON.stringify({ ...f.store.read(), format }, null, 2);
    f.store.replaceRaw(raw);
    let calls = 0;
    await expect(
      syncRecordOnce(
        {
          ...f.client,
          context: async () => {
            calls++;
            return f.client.context();
          },
        },
        f.store,
      ),
    ).rejects.toThrow("Unsupported record state format");
    await expect(suspendRecordSync(f.store)).rejects.toThrow();
    expect(calls).toBe(0);
    expect(f.store.raw()).toBe(raw);
  },
);

it("rolls back exhausted epochs and malformed active command history", async () => {
  const f = await fixture();
  await f.store.transaction((state) => {
    state.epoch = Number.MAX_SAFE_INTEGER;
  });
  const before = f.store.raw();
  await expect(suspendRecordSync(f.store)).rejects.toThrow("epoch exhausted");
  expect(f.store.raw()).toBe(before);
  const malformed = f.store.read();
  malformed.pending = [{ command: create(), attempted: false }];
  expect(() => parseRecordSyncState(malformed)).toThrow("active command queue");
});

it.each([
  "missing-watermark",
  "duplicate-head",
  "retired-active",
  "identity-payload",
  "extra-queue-field",
  "missing-context",
])("rejects corrupt persisted %s without repairing or overwriting it", async (kind) => {
  const f = await fixture();
  await f.send(create());
  const state = f.store.read();
  const head = state.records[0];
  if (kind === "missing-watermark") state.watermarks = [];
  if (kind === "duplicate-head") state.records.push(head);
  if (kind === "retired-active")
    state.retired.push({
      collection: head.collection,
      recordId: head.recordId,
      incarnation: head.incarnation,
    });
  if (kind === "identity-payload") state.watermarks[0].payload = { text: "unexpected content" };
  if (kind === "extra-queue-field") {
    const command = update(head);
    state.usedOperationIds.push(command.operationId);
    state.pending.push({ command, attempted: false, futureField: true });
  }
  if (kind === "missing-context") state.context = null;
  const raw = JSON.stringify(state, null, 2);
  f.store.replaceRaw(raw);
  await expect(syncRecordOnce(f.client, f.store)).rejects.toThrow();
  expect(f.store.raw()).toBe(raw);
});

it("an old failed handshake cannot quarantine a newer activation of even the same account", async () => {
  const f = await fixture();
  await enqueueRecordCommand(f.store, create());
  const arrived = deferred();
  const release = deferred();
  const old = syncRecordOnce(
    {
      ...f.client,
      context: async () => {
        arrived.resolve();
        await release.promise;
        throw new RecoveryRequiredError();
      },
    },
    f.store,
  ).then(
    () => null,
    (error) => error,
  );
  await arrived.promise;
  await activateRecordSession(f.store, await f.client.context());
  const before = f.store.raw();
  release.resolve();
  expect(await old).toBeInstanceOf(RecoveryRequiredError);
  expect(f.store.raw()).toBe(before);
  await syncRecordOnce(f.client, f.store);
  expect(count(f.directory)).toBe(1);
});

it("persists a payload-free retained marker and recreates with separate server/product identities", async () => {
  const f = await fixture();
  await f.send(retainedCreate());
  const old = f.store.read().records[0];
  const command = retainedErase(old);
  expect(await f.send(command)).toEqual({ outcome: "erased", hasMore: false });
  f.store.reopen();
  const marker = f.store.read().records[0];
  expect(marker).toMatchObject({
    incarnation: old.incarnation,
    deleted: true,
    payload: null,
    marker: command.marker,
  });
  await f.send(retainedRecreate(marker));
  const newer = f.store.read().records[0];
  expect(newer.incarnation).not.toBe(old.incarnation);
  expect(newer.payload.head.lineageId).not.toBe(old.payload.head.lineageId);
  expect(newer.incarnation).not.toBe(newer.payload.head.lineageId);
  expect(f.store.draft()).toBe("unsent offline draft");
});

it("retries an identical retained command after its completion response is lost and the client reopens", async () => {
  const f = await fixture();
  await f.send(retainedCreate());
  const command = retainedErase(f.store.read().records[0]);
  await enqueueRecordCommand(f.store, command);
  await expect(
    syncRecordOnce(
      {
        ...f.client,
        apply: async (request) => {
          await f.client.apply(request);
          throw new Error("lost retained response");
        },
      },
      f.store,
    ),
  ).rejects.toThrow("lost retained response");
  f.store.reopen();
  expect(f.store.read().pending).toEqual([{ command, attempted: true }]);
  expect(await syncRecordOnce(f.client, f.store)).toEqual({ outcome: "erased", hasMore: false });
  expect(f.store.read().records[0].marker).toEqual(command.marker);
  expect(count(f.directory)).toBe(1);
});

it("keeps a pending retained erase immutable without busy retrying or pulling", async () => {
  let fail = false;
  const f = await fixture((stage) => {
    if (fail && stage === "beforeWitness") throw new Error("unavailable");
  });
  await f.send(retainedCreate());
  const command = retainedErase(f.store.read().records[0]);
  await enqueueRecordCommand(f.store, command);
  fail = true;
  expect(
    await syncRecordOnce(
      {
        ...f.client,
        pull: async () => {
          throw new Error("must not pull");
        },
      },
      f.store,
    ),
  ).toEqual({ outcome: "pending", hasMore: true });
  f.store.reopen();
  expect(f.store.read().pending).toEqual([{ command, attempted: true }]);
  await expect(
    enqueueRecordCommand(f.store, retainedUpdate(f.store.read().records[0])),
  ).rejects.toThrow("pending work");
  fail = false;
  await syncRecordOnce(f.client, f.store);
  expect(f.store.read().records[0].marker).toEqual(command.marker);
});

it("a delayed retained-marker pull cannot replace a newer recreated head", async () => {
  const f = await fixture();
  await f.send(retainedCreate());
  const old = f.store.read().records[0];
  f.apply(retainedErase(old));
  const arrived = deferred();
  const release = deferred();
  const delayed = syncRecordOnce(
    {
      ...f.client,
      pull: async (request) => {
        const response = await f.client.pull(request);
        arrived.resolve(response.response.changes[0]);
        await release.promise;
        return response;
      },
    },
    f.store,
  );
  const marker = await arrived.promise;
  const newer = f.apply(retainedRecreate(marker)).record;
  await syncRecordOnce(f.client, f.store);
  release.resolve();
  await delayed;
  expect(f.store.read().records).toEqual([newer]);
  expect(f.store.read().retired.map((identity) => identity.incarnation)).toContain(old.incarnation);
});

it("restores the historical retained marker while quarantining offline edits of a now-absent recreation", async () => {
  const f = await fixture();
  const snapshot = f.lab.snapshot();
  await f.send(retainedCreate());
  const command = retainedErase(f.store.read().records[0]);
  await f.send(command);
  await f.send(retainedRecreate(f.store.read().records[0]));
  const edit = retainedUpdate(f.store.read().records[0]);
  await enqueueRecordCommand(f.store, edit);
  f.lab.recoverSnapshot(snapshot);
  freshSession(f.directory);
  await expect(syncRecordOnce(f.client, f.store)).rejects.toBeInstanceOf(RecoveryRequiredError);
  await activateRecordSession(f.store, await f.client.context());
  await syncRecordOnce(f.client, f.store);
  f.store.reopen();
  expect(f.store.read().records[0].marker).toEqual(command.marker);
  expect(f.store.read().pending).toEqual([]);
  expect(
    f.store
      .read()
      .quarantine.flatMap((view) => view.pending)
      .map((entry) => entry.command),
  ).toContainEqual(edit);
  expect(f.store.draft()).toBe("unsent offline draft");
});

it("rejects a retained pull that hides content inside the marker, without advancing the cursor", async () => {
  const f = await fixture();
  await f.send(retainedCreate());
  const before = f.store.raw();
  f.apply(retainedErase(f.store.read().records[0]));
  await expect(
    syncRecordOnce(
      {
        ...f.client,
        pull: async (request) => {
          const response = await f.client.pull(request);
          response.response.changes[0].marker.head.value.text = "unexpected content";
          return response;
        },
      },
      f.store,
    ),
  ).rejects.toThrow();
  expect(f.store.raw()).toBe(before);
  await syncRecordOnce(f.client, f.store);
  expect(f.store.read().records[0].payload).toBeNull();
});

it("does not turn a rejected generic marker upload into successful deletion or automatic recreation", async () => {
  const f = await fixture();
  await f.send(retainedCreate());
  const head = f.store.read().records[0];
  const command = { ...retainedUpdate(head), payload: retainedErase(head).marker };
  await enqueueRecordCommand(f.store, command);
  await expect(syncRecordOnce(f.client, f.store)).rejects.toThrow();
  expect(f.store.read().records).toEqual([head]);
  expect(f.store.read().pending).toEqual([{ command, attempted: true }]);
  expect(f.store.read().quarantine).toEqual([]);
});
