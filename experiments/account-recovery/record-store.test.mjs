import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { fixtureScope, seedAccount, withDatabase } from "./fixtures.mjs";
import { createRecoveryLab, RecoveryLab } from "./recovery.mjs";

const root = fileURLToPath(
  new URL(`../../.work/recovery-records-${randomUUID()}/`, import.meta.url),
);
mkdirSync(root, { recursive: true });
const child = fileURLToPath(new URL("./child.mjs", import.meta.url));
const create = (recordId = "a.b/c:@-1", operationId = randomUUID()) => ({
  operation: "create",
  operationId,
  collection: "notes-v1",
  recordId,
  expectedErased: null,
  payload: { text: "erased content", a: 1 },
});
const erase = (head, operationId = randomUUID()) => ({
  operation: "erase",
  operationId,
  collection: head.collection,
  recordId: head.recordId,
  incarnation: head.incarnation,
  baseRevision: head.revision,
});
const update = (head, payload = { text: "updated content" }, operationId = randomUUID()) => ({
  ...erase(head, operationId),
  operation: "update",
  payload,
});
function fixture(t, fault = () => {}) {
  const directory = join(root, randomUUID());
  createRecoveryLab(directory, fixtureScope).close();
  seedAccount(directory, "old");
  seedAccount(directory, "control");
  const lab = new RecoveryLab(directory, fixtureScope, fault);
  t.after(() => lab.close());
  const connection = lab.connectRecords("session-old");
  const context = connection.context();
  return {
    directory,
    lab,
    connection,
    context,
    apply: (command) => connection.apply({ context, command }).result,
  };
}
function pull(connection, context = connection.context(), cursor = 0, limit = 100) {
  return connection.pull({ context, query: { collection: "notes-v1", cursor, limit } }).response;
}
function freshSession(directory) {
  withDatabase(directory, "app.sqlite", (db) => {
    const now = new Date().toISOString();
    db.prepare(
      "INSERT INTO session(id,token,userId,expiresAt,createdAt,updatedAt) VALUES ('session-old','synthetic-new','old',?,?,?)",
    ).run(new Date(Date.now() + 3600000).toISOString(), now, now);
  });
}
function rows(directory, table) {
  return withDatabase(directory, "app.sqlite", (db) => db.prepare(`SELECT * FROM ${table}`).all());
}
function assertNoPayload(directory, incarnation) {
  for (const table of ["record_heads", "record_changes"]) {
    assert.ok(
      rows(directory, table)
        .filter((row) => row.incarnation === incarnation)
        .every((row) => row.deleted === 1 && row.payload === null),
    );
  }
  for (const row of rows(directory, "record_receipts").filter(
    (row) => row.incarnation === incarnation || row.result_incarnation === incarnation,
  )) {
    assert.equal(row.command, null);
    assert.equal(JSON.parse(row.result).status, "erased");
    assert.ok(!JSON.stringify(row).includes("erased content"));
  }
}

test("actual SQL create/update receipts survive reopening and reject altered retries", (t) => {
  const f = fixture(t);
  const command = create();
  const first = f.apply(command);
  assert.equal(first.status, "accepted");
  assert.equal(first.record.revision, 1);
  const reopened = new RecoveryLab(f.directory, fixtureScope);
  t.after(() => reopened.close());
  const retried = reopened.connectRecords("session-old").apply({
    context: f.context,
    command: { ...command, payload: { a: 1, text: "erased content" } },
  }).result;
  assert.deepEqual(retried, { ...first, replayed: true });
  for (const changed of [
    { ...command, recordId: "other" },
    { ...command, payload: {} },
    { ...command, operation: "update", incarnation: first.record.incarnation, baseRevision: 1 },
  ])
    assert.throws(() => f.apply(changed));
  const second = f.apply(update(first.record));
  assert.equal(second.record.incarnation, first.record.incarnation);
  assert.equal(second.record.revision, 2);
  assert.equal(rows(f.directory, "record_changes").length, 2);
});

test("erase/recreate preserves the new lifetime and scrubs accepted, conflict and command payloads", (t) => {
  const f = fixture(t);
  const command = create();
  const first = f.apply(command).record;
  const second = f.apply(update(first)).record;
  const conflictCommand = update(first, { text: "erased content conflict" });
  assert.equal(f.apply(conflictCommand).status, "conflict");
  const deletion = erase(second);
  assert.equal(f.apply(deletion).status, "erased");
  assertNoPayload(f.directory, first.incarnation);
  const marker = pull(f.connection).changes.at(-1);
  const next = f.apply({
    ...create(first.recordId),
    expectedErased: { incarnation: marker.incarnation, revision: marker.revision },
    payload: { text: "new lifetime" },
  }).record;
  assert.notEqual(next.incarnation, first.incarnation);
  for (const old of [command, deletion, conflictCommand, update(second)])
    assert.equal(f.apply(old).status, "erased");
  assertNoPayload(f.directory, first.incarnation);
  assert.equal(pull(f.connection).changes.at(-1).payload.text, "new lifetime");
  assert.throws(() => f.apply({ ...deletion, recordId: "other" }), /operation ID reused/);
});

test("wrong CAS creates no intent; forged incarnation and context cannot mutate data", (t) => {
  const f = fixture(t);
  const current = f.apply(create()).record;
  assert.equal(f.apply({ ...erase(current), baseRevision: 2 }).status, "conflict");
  assert.equal(
    f.apply({ ...update(current), incarnation: randomUUID() }).status,
    "incarnation_mismatch",
  );
  for (const name of ["instanceId", "databaseLineage", "accountGeneration", "recoveryGeneration"]) {
    assert.throws(
      () =>
        f.connection.apply({
          context: { ...f.context, [name]: randomUUID() },
          command: update(current),
        }),
      /fenced/,
    );
  }
  assert.equal(f.lab.status().intents, 0);
  assert.equal(rows(f.directory, "record_heads")[0].revision, 1);
  const other = f.lab.connectRecords("session-control");
  assert.equal(pull(other).changes.length, 0);
  assert.throws(() => other.apply({ context: f.context, command: erase(current) }), /fenced/);
  assert.equal(
    other.apply({ context: other.context(), command: create(current.recordId) }).result.status,
    "accepted",
  );
});

test("unsupported input and legacy/new protocol mixing fail before writes", async (t) => {
  const f = fixture(t);
  for (const command of [
    { ...create(), collection: "profiles" },
    { ...create(), userId: "control" },
    { ...create(), incarnation: randomUUID() },
  ])
    assert.throws(() => f.apply(command));
  f.apply(create());
  assert.throws(
    () =>
      f.lab.putNote({
        sessionId: "session-old",
        generation: f.context.recoveryGeneration,
        recordId: "other",
        text: "blocked",
      }),
    /coverage/,
  );
  await assert.rejects(
    f.lab.withRecoveryContext("session-old", { ...f.context, protocol: "recovery-v2" }, () =>
      assert.fail("must not execute"),
    ),
    /coverage/,
  );
  f.lab.putNote({
    sessionId: "session-control",
    generation: f.context.recoveryGeneration,
    recordId: "legacy",
    text: "legacy",
  });
  assert.throws(() => f.lab.connectRecords("session-control").context(), /baseline coverage/);
});

test("witness outage returns pending and blocks reads/writes until exact retry completes", (t) => {
  let fail = false;
  const f = fixture(t, (stage) => {
    if (fail && stage === "beforeWitness") throw new Error("offline witness");
  });
  const record = f.apply(create()).record;
  const deletion = erase(record);
  fail = true;
  assert.equal(f.apply(deletion).status, "pending");
  assert.throws(() => pull(f.connection), /pending/);
  assert.throws(() => f.apply(update(record)), /pending/);
  assert.throws(() => f.apply({ ...deletion, baseRevision: 2 }), /operation ID reused/);
  fail = false;
  assert.equal(f.apply(deletion).status, "erased");
  assert.equal(f.lab.status().intents, 1);
  assertNoPayload(f.directory, record.incarnation);
});

for (const stage of [
  "beforeIntent",
  "afterIntent",
  "beforeWitness",
  "afterWitness",
  "beforeAppCommit",
  "afterAppCommit",
  "beforeCompletion",
  "afterCompletion",
]) {
  test(`record erasure resumes after actual process exit at ${stage}`, (t) => {
    const f = fixture(t);
    const record = f.apply(create()).record;
    const command = erase(record);
    const result = spawnSync(
      process.execPath,
      [
        child,
        f.directory,
        "record-command",
        JSON.stringify({ context: f.context, command }),
        stage,
      ],
      { windowsHide: true },
    );
    assert.equal(result.status, 86, result.stderr.toString());
    if (stage !== "beforeIntent" && !["afterCompletion"].includes(stage))
      assert.throws(() => pull(f.connection), /pending/);
    assert.equal(f.apply(command).status, "erased");
    assert.deepEqual(f.lab.status(), {
      generation: f.context.recoveryGeneration,
      fence: "open",
      intents: 1,
      witnessed: 1,
      completed: 1,
    });
    assertNoPayload(f.directory, record.incarnation);
  });
}

for (const stage of ["beforeRecordCommit", "afterRecordCommit"]) {
  test(`creation is atomic and retryable after process exit at ${stage}`, (t) => {
    const f = fixture(t);
    const command = create();
    const result = spawnSync(
      process.execPath,
      [
        child,
        f.directory,
        "record-command",
        JSON.stringify({ context: f.context, command }),
        stage,
      ],
      { windowsHide: true },
    );
    assert.equal(result.status, 86, result.stderr.toString());
    assert.equal(rows(f.directory, "record_heads").length, stage === "beforeRecordCommit" ? 0 : 1);
    const retry = f.apply(command);
    assert.equal(retry.status, "accepted");
    assert.equal(retry.replayed, stage === "afterRecordCommit");
    assert.equal(rows(f.directory, "record_changes").length, 1);
  });
  test(`update retry has one effect after process exit at ${stage}`, (t) => {
    const f = fixture(t);
    const record = f.apply(create()).record;
    const command = update(record);
    const result = spawnSync(
      process.execPath,
      [
        child,
        f.directory,
        "record-command",
        JSON.stringify({ context: f.context, command }),
        stage,
      ],
      { windowsHide: true },
    );
    assert.equal(result.status, 86, result.stderr.toString());
    const retry = f.apply(command);
    assert.equal(retry.status, "accepted");
    assert.equal(retry.replayed, stage === "afterRecordCommit");
    assert.equal(retry.record.revision, 2);
    assert.equal(retry.record.incarnation, record.incarnation);
    assert.equal(rows(f.directory, "record_changes").length, 2);
  });
}

test("restore before creation, before erasure, after recreation and undo retain erasure coverage", (t) => {
  const f = fixture(t);
  const empty = f.lab.snapshot();
  const firstCommand = create();
  const first = f.apply(firstCommand).record;
  const early = f.lab.snapshot();
  const later = f.apply(update(first)).record;
  f.apply(erase(later));
  const marker = pull(f.connection).changes.at(-1);
  const second = f.apply({
    ...create(),
    expectedErased: { incarnation: marker.incarnation, revision: marker.revision },
    payload: { text: "surviving new lifetime" },
  }).record;
  const afterRecreate = f.lab.snapshot();
  for (const snapshot of [empty, early, afterRecreate, empty, afterRecreate]) {
    f.lab.recoverSnapshot(snapshot);
    assert.throws(
      () => f.connection.apply({ context: f.context, command: firstCommand }),
      /fenced/,
    );
    freshSession(f.directory);
    const context = f.connection.context();
    const latest = pull(f.connection, context).changes.at(-1);
    assert.equal(
      latest.incarnation,
      snapshot === afterRecreate ? second.incarnation : first.incarnation,
    );
    assert.equal(latest.deleted, snapshot !== afterRecreate);
    const retry = f.connection.apply({ context, command: firstCommand }).result;
    assert.ok(["erased", "conflict"].includes(retry.status));
    assertNoPayload(f.directory, first.incarnation);
  }
});

test("pagination is ordered and old erased content never reappears after compaction", (t) => {
  const f = fixture(t);
  const a = f.apply(create("a")).record;
  const b = f.apply(create("b")).record;
  f.apply(erase(a));
  const one = pull(f.connection, f.context, 0, 1);
  assert.equal(one.changes[0].incarnation, b.incarnation);
  assert.equal(one.hasMore, true);
  const two = pull(f.connection, f.context, one.nextCursor, 1);
  assert.equal(two.changes[0].deleted, true);
  assert.equal(two.hasMore, false);
  assert.deepEqual(pull(f.connection, f.context, two.nextCursor, 1).changes, []);
  assert.throws(() => pull(f.connection, f.context, two.nextCursor + 1), /cursor ahead/);
});

for (const table of ["record_lifetimes", "record_heads", "record_changes", "record_receipts"]) {
  test(`ignored insert in ${table} rolls back creation rather than acknowledging a partial write`, (t) => {
    const f = fixture(t);
    withDatabase(f.directory, "app.sqlite", (db) =>
      db.exec(
        `CREATE TRIGGER reject_insert BEFORE INSERT ON ${table} BEGIN SELECT RAISE(IGNORE); END;`,
      ),
    );
    assert.throws(() => f.apply(create()), /verification/);
    for (const name of [
      "record_lifetimes",
      "record_heads",
      "record_changes",
      "record_receipts",
      "record_cursors",
    ])
      assert.equal(rows(f.directory, name).length, 0);
  });
}

test("ignored erasure stays pending and cannot leak a surviving receipt", (t) => {
  const f = fixture(t);
  const record = f.apply(create()).record;
  const command = erase(record);
  withDatabase(f.directory, "app.sqlite", (db) =>
    db.exec(
      "CREATE TRIGGER reject_scrub BEFORE UPDATE ON record_receipts BEGIN SELECT RAISE(IGNORE); END;",
    ),
  );
  assert.equal(f.apply(command).status, "pending");
  assert.throws(() => pull(f.connection), /pending/);
  withDatabase(f.directory, "app.sqlite", (db) => db.exec("DROP TRIGGER reject_scrub"));
  assert.equal(f.apply(command).status, "erased");
  assertNoPayload(f.directory, record.incarnation);
});

test("account erasure dominates record history and preserves an unrelated account", (t) => {
  const f = fixture(t);
  const record = f.apply(create()).record;
  const other = f.lab.connectRecords("session-control");
  const control = other.apply({ context: other.context(), command: create() }).result.record;
  const snapshot = f.lab.snapshot();
  f.apply(erase(record));
  f.lab.requestDeletion({
    sessionId: "session-old",
    expectedUserId: "old",
    operationId: "delete-old",
    generation: f.context.recoveryGeneration,
  });
  f.lab.recoverSnapshot(snapshot);
  for (const name of [
    "record_lifetimes",
    "record_heads",
    "record_changes",
    "record_receipts",
    "record_cursors",
  ])
    assert.ok(rows(f.directory, name).every((row) => row.user_id !== "old"));
  assert.equal(rows(f.directory, "record_heads")[0].incarnation, control.incarnation);
});

function runChild(directory, request) {
  return new Promise((resolve, reject) => {
    const worker = spawn(
      process.execPath,
      [child, directory, "record-command", JSON.stringify(request), "unused"],
      { windowsHide: true },
    );
    let output = "";
    let error = "";
    worker.stdout.on("data", (chunk) => {
      output += chunk;
    });
    worker.stderr.on("data", (chunk) => {
      error += chunk;
    });
    worker.on("error", reject);
    worker.on("close", (code) => {
      if (code !== 0) reject(new Error(error));
      else {
        try {
          resolve(JSON.parse(output).result);
        } catch (failure) {
          reject(failure);
        }
      }
    });
  });
}
test("two processes racing to create or recreate produce exactly one new lifetime", async (t) => {
  const f = fixture(t);
  for (const expectedErased of [null, "after-erasure"]) {
    let expected = null;
    if (expectedErased) {
      const current = pull(f.connection).changes.at(-1);
      f.apply(erase(current));
      const marker = pull(f.connection).changes.at(-1);
      expected = { incarnation: marker.incarnation, revision: marker.revision };
    }
    const results = await Promise.all(
      [1, 2].map(() =>
        runChild(f.directory, {
          context: f.context,
          command: { ...create(), expectedErased: expected },
        }),
      ),
    );
    assert.deepEqual(results.map((result) => result.status).sort(), ["accepted", "conflict"]);
  }
  assert.equal(rows(f.directory, "record_lifetimes").length, 2);
});

test("racing update and erase have one serialized CAS outcome", async (t) => {
  const f = fixture(t);
  const record = f.apply(create()).record;
  const results = await Promise.all(
    [update(record), erase(record)].map((command) =>
      runChild(f.directory, { context: f.context, command }),
    ),
  );
  if (results[0].status === "accepted") {
    assert.equal(results[1].status, "conflict");
    assert.equal(f.lab.status().intents, 0);
  } else {
    assert.deepEqual(
      results.map((result) => result.status),
      ["erased", "erased"],
    );
    assertNoPayload(f.directory, record.incarnation);
  }
});

test("multiple erased lifetimes replay in order, including maximum-length IDs", (t) => {
  const f = fixture(t);
  const empty = f.lab.snapshot();
  const id = `a.b/c:@${"x".repeat(121)}`;
  let previous = null;
  const erasedIds = [];
  for (let i = 0; i < 3; i++) {
    const record = f.apply({ ...create(id), expectedErased: previous }).record;
    f.apply(erase(record));
    erasedIds.push(record.incarnation);
    const marker = pull(f.connection).changes.at(-1);
    previous = { incarnation: marker.incarnation, revision: marker.revision };
  }
  f.lab.recoverSnapshot(empty);
  freshSession(f.directory);
  assert.equal(pull(f.connection).changes.at(-1).recordId, id);
  for (const incarnation of erasedIds) assertNoPayload(f.directory, incarnation);
});

test("internal resume finishes pending erasure without renewing an expired user session", (t) => {
  let fail = false;
  const f = fixture(t, (stage) => {
    if (fail && stage === "beforeWitness") throw new Error("unavailable");
  });
  const record = f.apply(create()).record;
  fail = true;
  assert.equal(f.apply(erase(record)).status, "pending");
  withDatabase(f.directory, "app.sqlite", (db) =>
    db.prepare("UPDATE session SET expiresAt='2000-01-01T00:00:00.000Z'").run(),
  );
  assert.throws(() => f.connection.context(), /Session rejected/);
  fail = false;
  const operation = withDatabase(
    f.directory,
    "history.sqlite",
    (db) => db.prepare("SELECT operation FROM intent").get().operation,
  );
  f.lab.resume(operation);
  assertNoPayload(f.directory, record.incarnation);
  assert.throws(() => f.connection.context(), /Session rejected/);
});

for (const stage of ["afterRecoveryClose", "afterSnapshotRestore", "afterReplay", "beforeReopen"]) {
  test(`record restoration stays closed after process exit at ${stage}`, (t) => {
    const f = fixture(t);
    const snapshot = f.lab.snapshot();
    const record = f.apply(create()).record;
    f.apply(erase(record));
    const childResult = spawnSync(
      process.execPath,
      [child, f.directory, "recover", snapshot, stage],
      { windowsHide: true },
    );
    assert.equal(childResult.status, 86, childResult.stderr.toString());
    assert.equal(f.lab.status().fence, "closed");
    assert.throws(() => f.connection.context(), /fenced/);
    f.lab.recoverSnapshot(snapshot);
    freshSession(f.directory);
    assert.equal(pull(f.connection).changes.at(-1).deleted, true);
    assertNoPayload(f.directory, record.incarnation);
  });
}

test("missing lifetime coverage or erased change cannot be served", (t) => {
  const f = fixture(t);
  const record = f.apply(create()).record;
  f.apply(erase(record));
  withDatabase(f.directory, "app.sqlite", (db) => db.prepare("DELETE FROM record_changes").run());
  assert.throws(() => pull(f.connection), /change missing/);
  withDatabase(f.directory, "app.sqlite", (db) => db.prepare("DELETE FROM record_lifetimes").run());
  assert.throws(() => f.connection.context(), /coverage missing/);
});

test("cursor capacity and revision limits reserve erasure instead of allowing a final live write", (t) => {
  const f = fixture(t);
  const record = f.apply(create()).record;
  withDatabase(f.directory, "app.sqlite", (db) => {
    db.prepare("UPDATE record_heads SET revision=?").run(Number.MAX_SAFE_INTEGER - 1);
    db.prepare("UPDATE record_cursors SET cursor=?").run(Number.MAX_SAFE_INTEGER - 1);
  });
  assert.throws(() => f.apply(update({ ...record, revision: Number.MAX_SAFE_INTEGER - 1 })));
  assert.throws(() => f.apply(create("another")), /capacity exhausted/);
  assert.equal(
    f.apply(erase({ ...record, revision: Number.MAX_SAFE_INTEGER - 1 })).status,
    "erased",
  );
  const marker = pull(f.connection).changes.at(-1);
  assert.equal(marker.revision, Number.MAX_SAFE_INTEGER);
  assert.equal(marker.cursor, Number.MAX_SAFE_INTEGER);
  assert.equal(rows(f.directory, "record_lifetimes").length, 1);
});

test("an older lab is not silently upgraded or given record coverage", (t) => {
  const f = fixture(t);
  withDatabase(f.directory, "app.sqlite", (db) => {
    for (const table of [
      "record_lifetimes",
      "record_heads",
      "record_changes",
      "record_receipts",
      "record_cursors",
    ])
      db.exec(`DROP TABLE ${table}`);
  });
  assert.throws(() => f.connection.context(), /no such table/);
  assert.equal(
    withDatabase(
      f.directory,
      "app.sqlite",
      (db) =>
        db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name='record_heads'").get().n,
    ),
    0,
  );
  f.lab.putNote({
    sessionId: "session-old",
    generation: f.context.recoveryGeneration,
    recordId: "legacy",
    text: "preserved",
  });
  assert.equal(rows(f.directory, "sync_records").length, 1);
});
