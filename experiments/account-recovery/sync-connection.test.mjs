import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import {
  activateRecoveredSession,
  createRecoverySyncClient,
  createRecoverySyncState,
  RecoveryRequiredError,
  syncOnceWithRecovery,
} from "../../packages/client-core/src/recovery.ts";
import { fixtureScope, seedAccount, withDatabase } from "./fixtures.mjs";
import { createRecoveryLab } from "./recovery.mjs";
import { connectRecoverySync } from "./sync-connection.mjs";

const root = fileURLToPath(
  new URL(`../../.work/recovery-lab-sync-${randomUUID()}/`, import.meta.url),
);
mkdirSync(root, { recursive: true });
const labs = [];
afterEach(() => {
  for (const lab of labs.splice(0)) lab.close();
});
function fixture() {
  const directory = join(root, randomUUID());
  const lab = createRecoveryLab(directory, fixtureScope);
  labs.push(lab);
  seedAccount(directory, "old");
  seedAccount(directory, "control");
  const transport = connectRecoverySync(lab, "session-old");
  const client = createRecoverySyncClient({ transport, authHeaders: async () => ({}) });
  return { directory, lab, client, transport };
}
const mutation = {
  mutationId: "write-1",
  collection: "notes-v1",
  recordId: "note-1",
  operation: "put",
  baseRevision: 0,
  payload: { text: "synthetic" },
};
const count = (directory) =>
  withDatabase(
    directory,
    "app.sqlite",
    (db) => db.prepare("SELECT COUNT(*) AS n FROM sync_records").get().n,
  );

it("runs explicit v2 requests through actual Worker sync SQL with account isolation", async () => {
  const { directory, lab, client } = fixture();
  const context = await client.context();
  const response = await client.push({ context, request: { mutations: [mutation] } });
  expect(response.response.results[0]).toMatchObject({ status: "accepted", replayed: false });
  const retry = await client.push({ context, request: { mutations: [mutation] } });
  expect(retry.response.results[0].replayed).toBe(true);
  expect(count(directory)).toBe(1);
  const other = createRecoverySyncClient({
    transport: connectRecoverySync(lab, "session-control"),
    authHeaders: async () => ({}),
  });
  expect(
    (await other.pull({ context: await other.context(), request: { cursor: 0, limit: 10 } }))
      .response.changes,
  ).toEqual([]);
  expect(
    (await client.pull({ context, request: { cursor: 0, limit: 10 } })).response.changes,
  ).toHaveLength(1);
});

it.each(["instanceId", "databaseLineage", "accountGeneration", "recoveryGeneration"])(
  "rejects a changed %s at the SQL effect boundary",
  async (key) => {
    const { directory, client } = fixture();
    const context = { ...(await client.context()), [key]: randomUUID() };
    await expect(client.push({ context, request: { mutations: [mutation] } })).rejects.toThrow(
      "Recovery changed",
    );
    expect(count(directory)).toBe(0);
  },
);

it("rejects a pre-restore request even with a freshly established session", async () => {
  const { directory, lab, client } = fixture();
  const old = await client.context();
  const snapshot = lab.snapshot();
  lab.recoverSnapshot(snapshot);
  withDatabase(directory, "app.sqlite", (db) => {
    const now = new Date().toISOString();
    db.prepare(
      "INSERT INTO session(id,token,userId,expiresAt,createdAt,updatedAt) VALUES ('session-old','synthetic-new','old',?,?,?)",
    ).run(new Date(Date.now() + 3_600_000).toISOString(), now, now);
  });
  await expect(client.push({ context: old, request: { mutations: [mutation] } })).rejects.toThrow(
    "Recovery changed",
  );
  expect(count(directory)).toBe(0);
  await client.push({ context: await client.context(), request: { mutations: [mutation] } });
  expect(count(directory)).toBe(1);
});

it("does not accept generation-less v1 requests or uncovered record erasures", async () => {
  const { directory, client, transport } = fixture();
  await expect(client.push({ request: { mutations: [mutation] } })).rejects.toThrow();
  expect(
    (
      await transport.send({
        method: "POST",
        path: "/v1/sync/push",
        body: { mutations: [mutation] },
      })
    ).status,
  ).toBe(404);
  const { payload, ...deletion } = mutation;
  await expect(
    client.push({
      context: await client.context(),
      request: { mutations: [{ ...deletion, operation: "delete" }] },
    }),
  ).rejects.toThrow("501");
  expect(count(directory)).toBe(0);
});

it("keeps a durable offline queue quarantined across restore, reopening and fresh sync", async () => {
  const { directory, lab, client } = fixture();
  const path = join(directory, "client.sqlite");
  let db = new DatabaseSync(path);
  try {
    // Minimal durable host fixture; product-only data is outside recovery state.
    db.exec(
      "CREATE TABLE state(value TEXT NOT NULL); CREATE TABLE local_only(value TEXT NOT NULL)",
    );
    db.prepare("INSERT INTO state VALUES (?)").run(JSON.stringify(createRecoverySyncState()));
    db.prepare("INSERT INTO local_only VALUES (?)").run("offline draft");
    const store = {
      async transaction(change) {
        db.exec("BEGIN IMMEDIATE");
        try {
          const state = JSON.parse(db.prepare("SELECT value FROM state").get().value);
          const result = change(state);
          db.prepare("UPDATE state SET value=?").run(JSON.stringify(state));
          db.exec("COMMIT");
          return result;
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      },
    };
    const oldContext = await client.context();
    await activateRecoveredSession(store, oldContext);
    await store.transaction((state) => state.pending.push(mutation));
    expect(await syncOnceWithRecovery(client, store)).toMatchObject({ accepted: 1, pulled: 1 });
    const snapshot = lab.snapshot();
    const offline = { ...mutation, mutationId: "offline-2", recordId: "offline-2" };
    await store.transaction((state) => state.pending.push(offline));

    lab.recoverSnapshot(snapshot);
    // Model fresh authentication without using an external identity provider.
    withDatabase(directory, "app.sqlite", (app) => {
      const now = new Date().toISOString();
      app
        .prepare(
          "INSERT INTO session(id,token,userId,expiresAt,createdAt,updatedAt) VALUES ('session-old','synthetic-new','old',?,?,?)",
        )
        .run(new Date(Date.now() + 3_600_000).toISOString(), now, now);
    });
    await expect(syncOnceWithRecovery(client, store)).rejects.toBeInstanceOf(RecoveryRequiredError);
    db.close();
    db = new DatabaseSync(path);
    const quarantined = await store.transaction((state) => structuredClone(state));
    expect(quarantined).toMatchObject({
      context: null,
      pending: [],
      records: [],
      cursor: 0,
      quarantine: [{ context: oldContext, pending: [offline] }],
    });
    expect(count(directory)).toBe(1);

    const freshContext = await client.context();
    expect(freshContext.recoveryGeneration).not.toBe(oldContext.recoveryGeneration);
    await activateRecoveredSession(store, freshContext);
    const fresh = { ...mutation, mutationId: "fresh-3", recordId: "fresh-3" };
    await store.transaction((state) => state.pending.push(fresh));
    expect(await syncOnceWithRecovery(client, store)).toMatchObject({ accepted: 1, pulled: 2 });
    expect(await store.transaction((state) => state.quarantine)).toEqual(quarantined.quarantine);
    expect(await store.transaction((state) => state.pending)).toEqual([]);
    expect(db.prepare("SELECT value FROM local_only").get().value).toBe("offline draft");
    expect(
      withDatabase(directory, "app.sqlite", (app) =>
        app
          .prepare("SELECT record_id FROM sync_records WHERE user_id='old' ORDER BY record_id")
          .all(),
      ),
    ).toEqual([{ record_id: "fresh-3" }, { record_id: "note-1" }]);
  } finally {
    db.close();
  }
});
